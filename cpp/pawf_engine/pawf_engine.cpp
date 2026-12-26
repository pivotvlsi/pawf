#include "../pawf_common.h"
#include "../pawf_reader.h"

#include <algorithm>
#include <chrono>
#include <cstring>
#include <fstream>
#include <iostream>
#include <sstream>
#include <string>
#include <unordered_map>
#include <vector>

namespace {

struct CachedSignal {
    std::vector<uint64_t> timestamps;
    std::vector<uint8_t> values;
    int width = 1;
    int val_bytes = 1;
};

class PawfLazyEngine {
public:
    bool open_file(const std::string& path, std::string& err) {
        close_file();
        file_.open(path, std::ios::binary | std::ios::ate);
        if (!file_) {
            err = "Failed to open PAWF file: " + path;
            return false;
        }
        file_size_ = static_cast<uint64_t>(file_.tellg());
        if (file_size_ < 32) {
            err = "Invalid PAWF file: smaller than 32 bytes";
            close_file();
            return false;
        }

        // 1. Read 16-byte Magic Header
        uint8_t header[16];
        file_.seekg(0, std::ios::beg);
        file_.read(reinterpret_cast<char*>(header), 16);
        if (std::memcmp(header, pawf::MAGIC_HEADER, 8) != 0) {
            err = "Invalid PAWF magic header";
            close_file();
            return false;
        }
        uint64_t json_len = pawf::read_u64_le(header + 8);

        // 2. Read 16-byte Footer
        uint8_t footer[16];
        file_.seekg(static_cast<std::streamoff>(file_size_ - 16), std::ios::beg);
        file_.read(reinterpret_cast<char*>(footer), 16);
        if (std::memcmp(footer + 8, pawf::MAGIC_FOOTER, 8) != 0) {
            err = "Invalid PAWF EOF footer";
            close_file();
            return false;
        }
        uint64_t json_offset = pawf::read_u64_le(footer);
        if (json_offset + json_len > file_size_ - 16) {
            err = "PAWF JSON directory exceeds file bounds";
            close_file();
            return false;
        }

        // 3. Read ONLY the JSON directory (O(1) lazy open — no signal streams read!)
        std::string json_str(static_cast<size_t>(json_len), '\0');
        file_.seekg(static_cast<std::streamoff>(json_offset), std::ios::beg);
        file_.read(json_str.data(), static_cast<std::streamsize>(json_len));

        try {
            meta_ = pawf::parse_metadata_json(json_str);
        } catch (const std::exception& ex) {
            err = std::string("JSON parse error: ") + ex.what();
            close_file();
            return false;
        }

        file_path_ = path;
        is_open_ = true;
        return true;
    }

    void close_file() {
        if (file_.is_open()) file_.close();
        cache_.clear();
        meta_ = pawf::PawfMetadata{};
        file_path_.clear();
        file_size_ = 0;
        is_open_ = false;
    }

    // Lazily seek & decode a single signal on demand
    const CachedSignal* get_or_load_signal(uint32_t sig_id, bool& cache_hit, std::string& err) {
        if (!is_open_) {
            err = "No PAWF file is currently open";
            return nullptr;
        }
        auto it = cache_.find(sig_id);
        if (it != cache_.end()) {
            cache_hit = true;
            return &it->second;
        }
        cache_hit = false;

        if (sig_id >= meta_.signals.size()) {
            err = "Signal ID out of range: " + std::to_string(sig_id);
            return nullptr;
        }
        const auto& sm = meta_.signals[sig_id];
        if (sm.stream_offset + sm.stream_bytes > file_size_ - 16) {
            err = "Signal stream exceeds file bounds";
            return nullptr;
        }

        std::vector<uint8_t> raw(static_cast<size_t>(sm.stream_bytes));
        if (sm.stream_bytes > 0) {
            file_.seekg(static_cast<std::streamoff>(sm.stream_offset), std::ios::beg);
            file_.read(reinterpret_cast<char*>(raw.data()), static_cast<std::streamsize>(sm.stream_bytes));
        }

        CachedSignal cs;
        cs.width = sm.width;
        cs.val_bytes = pawf::value_byte_count(sm.width);
        if (!raw.empty()) {
            PawfSignalDecoder::decode_stream(raw.data(), raw.size(), sm.width, cs.timestamps, cs.values);
        }

        auto [ins_it, _] = cache_.emplace(sig_id, std::move(cs));
        return &ins_it->second;
    }

    std::string build_info_json(double elapsed_ms) const {
        std::ostringstream oss;
        oss << "{\"ok\":true,\"elapsed_ms\":" << elapsed_ms
            << ",\"file_size\":" << file_size_
            << ",\"cached_signals\":" << cache_.size()
            << ",\"pawf_version\":\"" << pawf::json_escape(meta_.pawf_version) << "\""
            << ",\"timescale\":\"" << pawf::json_escape(meta_.timescale) << "\""
            << ",\"top_module\":\"" << pawf::json_escape(meta_.top_module) << "\""
            << ",\"date\":\"" << pawf::json_escape(meta_.date) << "\""
            << ",\"signals\":[";
        for (size_t i = 0; i < meta_.signals.size(); ++i) {
            const auto& s = meta_.signals[i];
            if (i > 0) oss << ",";
            oss << "{\"id\":" << s.id
                << ",\"name\":\"" << pawf::json_escape(s.name) << "\""
                << ",\"path\":\"" << pawf::json_escape(s.path) << "\""
                << ",\"width\":" << s.width
                << ",\"stream_bytes\":" << s.stream_bytes
                << ",\"transition_count\":" << s.transition_count << "}";
        }
        oss << "]}";
        return oss.str();
    }

    std::string build_signal_json(uint32_t sig_id,
                                  bool has_window,
                                  uint64_t t_start,
                                  uint64_t t_end,
                                  size_t max_points) {
        auto t0 = std::chrono::steady_clock::now();
        bool cache_hit = false;
        std::string err;
        const CachedSignal* cs = get_or_load_signal(sig_id, cache_hit, err);
        if (!cs) {
            return "{\"ok\":false,\"error\":\"" + pawf::json_escape(err) + "\"}";
        }

        size_t total = cs->timestamps.size();
        size_t i_begin = 0;
        size_t i_end = total;

        if (has_window && total > 0) {
            // Include the transition active at or just before t_start
            i_begin = PawfSignalDecoder::find_transition_index(cs->timestamps, t_start);
            auto it_end = std::upper_bound(cs->timestamps.begin(), cs->timestamps.end(), t_end);
            i_end = static_cast<size_t>(std::distance(cs->timestamps.begin(), it_end));
            if (i_end < i_begin) i_end = i_begin;
        }

        size_t count = (i_end > i_begin) ? (i_end - i_begin) : 0;
        size_t step = 1;
        if (max_points > 0 && count > max_points) {
            step = (count + max_points - 1) / max_points;
        }

        uint64_t min_t = (total > 0) ? cs->timestamps.front() : 0;
        uint64_t max_t = (total > 0) ? cs->timestamps.back() : 0;

        auto t1 = std::chrono::steady_clock::now();
        double elapsed_ms = std::chrono::duration<double, std::milli>(t1 - t0).count();

        std::ostringstream oss;
        oss << "{\"ok\":true,\"id\":" << sig_id
            << ",\"width\":" << cs->width
            << ",\"cache_hit\":" << (cache_hit ? "true" : "false")
            << ",\"cached_signals\":" << cache_.size()
            << ",\"total_transitions\":" << total
            << ",\"min_time\":\"" << min_t << "\""
            << ",\"max_time\":\"" << max_t << "\""
            << ",\"elapsed_ms\":" << elapsed_ms
            << ",\"transitions\":[";

        bool first = true;
        for (size_t i = i_begin; i < i_end; i += step) {
            const uint8_t* vptr = cs->values.data() + i * static_cast<size_t>(cs->val_bytes);
            std::string bits = pawf::unpack_bitstring(vptr, cs->width);
            if (!first) oss << ",";
            first = false;
            oss << "[\"" << cs->timestamps[i] << "\",\"" << bits << "\"]";
        }
        // Always include the last transition in window if decimated
        if (step > 1 && i_end > i_begin && ((i_end - 1 - i_begin) % step) != 0) {
            size_t last = i_end - 1;
            const uint8_t* vptr = cs->values.data() + last * static_cast<size_t>(cs->val_bytes);
            std::string bits = pawf::unpack_bitstring(vptr, cs->width);
            if (!first) oss << ",";
            oss << "[\"" << cs->timestamps[last] << "\",\"" << bits << "\"]";
        }
        oss << "]}";
        return oss.str();
    }

private:
    std::ifstream file_;
    std::string file_path_;
    uint64_t file_size_ = 0;
    bool is_open_ = false;
    pawf::PawfMetadata meta_;
    std::unordered_map<uint32_t, CachedSignal> cache_;
};

void run_server_loop() {
    PawfLazyEngine engine;
    std::string line;
    while (std::getline(std::cin, line)) {
        if (line.empty()) continue;
        try {
            pawf::JsonParser parser(line);
            pawf::JsonValue req = parser.parse();
            const auto* cmd_v = req.get("cmd");
            if (!cmd_v || cmd_v->type != pawf::JsonValue::String) {
                std::cout << "{\"ok\":false,\"error\":\"Missing cmd\"}\n" << std::flush;
                continue;
            }
            const std::string& cmd = cmd_v->str_val;
            if (cmd == "open") {
                const auto* path_v = req.get("path");
                if (!path_v || path_v->type != pawf::JsonValue::String) {
                    std::cout << "{\"ok\":false,\"error\":\"Missing path\"}\n" << std::flush;
                    continue;
                }
                auto t0 = std::chrono::steady_clock::now();
                std::string err;
                if (!engine.open_file(path_v->str_val, err)) {
                    std::cout << "{\"ok\":false,\"error\":\"" << pawf::json_escape(err) << "\"}\n" << std::flush;
                } else {
                    auto t1 = std::chrono::steady_clock::now();
                    double ms = std::chrono::duration<double, std::milli>(t1 - t0).count();
                    std::cout << engine.build_info_json(ms) << "\n" << std::flush;
                }
            } else if (cmd == "load_signal") {
                const auto* id_v = req.get("id");
                if (!id_v) {
                    std::cout << "{\"ok\":false,\"error\":\"Missing signal id\"}\n" << std::flush;
                    continue;
                }
                uint32_t sig_id = static_cast<uint32_t>(id_v->uint_val);
                bool has_win = false;
                uint64_t t_start = 0, t_end = UINT64_MAX;
                size_t max_pts = 8000;
                if (const auto* s = req.get("start")) {
                    has_win = true;
                    t_start = (s->type == pawf::JsonValue::String) ? std::stoull(s->str_val) : s->uint_val;
                }
                if (const auto* e = req.get("end")) {
                    has_win = true;
                    t_end = (e->type == pawf::JsonValue::String) ? std::stoull(e->str_val) : e->uint_val;
                }
                if (const auto* m = req.get("max_points")) {
                    max_pts = static_cast<size_t>(m->uint_val);
                }
                std::cout << engine.build_signal_json(sig_id, has_win, t_start, t_end, max_pts)
                          << "\n" << std::flush;
            } else if (cmd == "quit") {
                std::cout << "{\"ok\":true}\n" << std::flush;
                break;
            } else {
                std::cout << "{\"ok\":false,\"error\":\"Unknown cmd: " << pawf::json_escape(cmd) << "\"}\n"
                          << std::flush;
            }
        } catch (const std::exception& ex) {
            std::cout << "{\"ok\":false,\"error\":\"" << pawf::json_escape(ex.what()) << "\"}\n" << std::flush;
        }
    }
}

} // namespace

int main(int argc, char* argv[]) {
    std::ios::sync_with_stdio(false);
    std::cin.tie(nullptr);

    if (argc >= 2 && std::string(argv[1]) == "--server") {
        run_server_loop();
        return 0;
    }
    if (argc == 3 && std::string(argv[1]) == "--info") {
        PawfLazyEngine engine;
        auto t0 = std::chrono::steady_clock::now();
        std::string err;
        if (!engine.open_file(argv[2], err)) {
            std::cerr << "{\"ok\":false,\"error\":\"" << pawf::json_escape(err) << "\"}\n";
            return 1;
        }
        auto t1 = std::chrono::steady_clock::now();
        double ms = std::chrono::duration<double, std::milli>(t1 - t0).count();
        std::cout << engine.build_info_json(ms) << "\n";
        return 0;
    }
    if (argc == 4 && std::string(argv[1]) == "--signal") {
        PawfLazyEngine engine;
        std::string err;
        if (!engine.open_file(argv[2], err)) {
            std::cerr << "{\"ok\":false,\"error\":\"" << pawf::json_escape(err) << "\"}\n";
            return 1;
        }
        uint32_t sig_id = static_cast<uint32_t>(std::stoul(argv[3]));
        std::cout << engine.build_signal_json(sig_id, false, 0, UINT64_MAX, 0) << "\n";
        return 0;
    }

    std::cerr << "Usage:\n"
              << "  " << argv[0] << " --server\n"
              << "  " << argv[0] << " --info <file.pawf>\n"
              << "  " << argv[0] << " --signal <file.pawf> <signal_id>\n";
    return 1;
}
