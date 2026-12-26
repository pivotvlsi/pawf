#include "../pawf_common.h"

#include <algorithm>
#include <cstring>
#include <fstream>
#include <iostream>
#include <map>
#include <memory>
#include <queue>
#include <string>
#include <vector>

namespace {

// Generate compact VCD identifier code using printable ASCII '!' (33) through '~' (126)
std::string make_vcd_id(size_t index) {
    constexpr size_t BASE = 94; // 126 - 33 + 1
    std::string id;
    size_t n = index;
    do {
        id.push_back(static_cast<char>(33 + (n % BASE)));
        n /= BASE;
    } while (n > 0);
    return id;
}

struct ScopeNode {
    std::map<std::string, std::unique_ptr<ScopeNode>> children;
    std::vector<size_t> signal_indices;
};

void insert_signal_into_tree(ScopeNode& root, const std::string& path, size_t sig_idx) {
    ScopeNode* curr = &root;
    size_t start = 0;
    while (true) {
        size_t dot = path.find('.', start);
        if (dot == std::string::npos) {
            curr->signal_indices.push_back(sig_idx);
            break;
        }
        std::string scope = path.substr(start, dot - start);
        if (!scope.empty()) {
            auto& child = curr->children[scope];
            if (!child) child = std::make_unique<ScopeNode>();
            curr = child.get();
        }
        start = dot + 1;
    }
}

void write_scope_tree(std::ostream& out,
                      const ScopeNode& node,
                      const std::vector<pawf::SignalMeta>& signals,
                      const std::vector<std::string>& vcd_ids) {
    for (size_t idx : node.signal_indices) {
        const auto& s = signals[idx];
        std::string ref_name = s.name;
        if (ref_name.empty()) {
            size_t dot = s.path.rfind('.');
            ref_name = (dot == std::string::npos) ? s.path : s.path.substr(dot + 1);
        }
        out << "$var wire " << s.width << " " << vcd_ids[idx] << " " << ref_name << " $end\n";
    }
    for (const auto& kv : node.children) {
        out << "$scope module " << kv.first << " $end\n";
        write_scope_tree(out, *kv.second, signals, vcd_ids);
        out << "$upscope $end\n";
    }
}

struct DecodedSignal {
    std::vector<uint64_t> timestamps;
    std::vector<uint8_t> values;
    int width = 1;
    int val_bytes = 1;
};

struct MergeEntry {
    uint64_t timestamp;
    size_t sig_idx;
    size_t trans_idx;

    bool operator>(const MergeEntry& other) const {
        if (timestamp != other.timestamp) return timestamp > other.timestamp;
        if (sig_idx != other.sig_idx) return sig_idx > other.sig_idx;
        return trans_idx > other.trans_idx;
    }
};

void convert_pawf_to_vcd(const std::string& pawf_path, const std::string& vcd_path) {
    std::ifstream in(pawf_path, std::ios::binary | std::ios::ate);
    if (!in) {
        throw std::runtime_error("Failed to open input PAWF file: " + pawf_path);
    }

    std::streamsize file_size = in.tellg();
    if (file_size < 32) {
        throw std::runtime_error("Invalid PAWF file: smaller than 32 bytes");
    }

    in.seekg(0, std::ios::beg);
    std::vector<uint8_t> buf(static_cast<size_t>(file_size));
    if (!in.read(reinterpret_cast<char*>(buf.data()), file_size)) {
        throw std::runtime_error("Failed to read PAWF file: " + pawf_path);
    }

    // 1. Validate Magic Header
    if (std::memcmp(buf.data(), pawf::MAGIC_HEADER, 8) != 0) {
        throw std::runtime_error("Invalid PAWF magic header");
    }
    uint64_t json_len = pawf::read_u64_le(buf.data() + 8);

    // 2. Validate Footer
    if (std::memcmp(buf.data() + file_size - 8, pawf::MAGIC_FOOTER, 8) != 0) {
        throw std::runtime_error("Invalid PAWF EOF footer marker");
    }
    uint64_t json_offset = pawf::read_u64_le(buf.data() + file_size - 16);

    if (json_offset + json_len > static_cast<uint64_t>(file_size) - 16) {
        throw std::runtime_error("PAWF JSON directory exceeds file bounds");
    }

    // 3. Parse JSON Directory
    std::string json_str(reinterpret_cast<const char*>(buf.data() + json_offset),
                         static_cast<size_t>(json_len));
    pawf::PawfMetadata meta = pawf::parse_metadata_json(json_str);

    // 4. Decode all signal streams
    size_t num_signals = meta.signals.size();
    std::vector<DecodedSignal> decoded(num_signals);
    std::vector<std::string> vcd_ids(num_signals);

    for (size_t i = 0; i < num_signals; ++i) {
        const auto& sm = meta.signals[i];
        vcd_ids[i] = make_vcd_id(i);

        if (sm.width <= 0) {
            throw std::runtime_error("Invalid signal width for signal: " + sm.path);
        }
        if (sm.stream_offset + sm.stream_bytes > static_cast<uint64_t>(file_size) - 16) {
            throw std::runtime_error("Signal stream exceeds file bounds for signal: " + sm.path);
        }

        auto& ds = decoded[i];
        ds.width = sm.width;
        ds.val_bytes = pawf::value_byte_count(sm.width);

        const uint8_t* ptr = buf.data() + sm.stream_offset;
        const uint8_t* end = ptr + sm.stream_bytes;
        uint64_t current_time = 0;

        while (ptr < end) {
            uint64_t delta_t = pawf::decode_leb128(ptr, end);
            current_time += delta_t;
            if (ptr + ds.val_bytes > end) {
                throw std::runtime_error("Truncated packed value in signal stream: " + sm.path);
            }
            ds.timestamps.push_back(current_time);
            ds.values.insert(ds.values.end(), ptr, ptr + ds.val_bytes);
            ptr += ds.val_bytes;
        }
    }

    // 5. Write VCD Header
    std::ofstream out(vcd_path, std::ios::binary | std::ios::trunc);
    if (!out) {
        throw std::runtime_error("Failed to open output VCD file: " + vcd_path);
    }

    if (!meta.date.empty()) {
        out << "$date\n  " << meta.date << "\n$end\n";
    }
    out << "$version\n  PAWF pawf2vcd v" << meta.pawf_version << "\n$end\n";
    out << "$timescale\n  " << (meta.timescale.empty() ? "1ns" : meta.timescale) << "\n$end\n";

    ScopeNode root;
    for (size_t i = 0; i < num_signals; ++i) {
        insert_signal_into_tree(root, meta.signals[i].path, i);
    }
    write_scope_tree(out, root, meta.signals, vcd_ids);
    out << "$enddefinitions $end\n";

    // 6. K-way chronological merge of all signal streams via min-heap
    std::priority_queue<MergeEntry, std::vector<MergeEntry>, std::greater<MergeEntry>> pq;
    for (size_t i = 0; i < num_signals; ++i) {
        if (!decoded[i].timestamps.empty()) {
            pq.push({decoded[i].timestamps[0], i, 0});
        }
    }

    bool has_emitted_time = false;
    uint64_t last_emitted_time = 0;

    while (!pq.empty()) {
        MergeEntry top = pq.top();
        pq.pop();

        if (!has_emitted_time || top.timestamp != last_emitted_time) {
            out << "#" << top.timestamp << "\n";
            last_emitted_time = top.timestamp;
            has_emitted_time = true;
        }

        const auto& ds = decoded[top.sig_idx];
        const uint8_t* val_ptr = ds.values.data() + top.trans_idx * static_cast<size_t>(ds.val_bytes);
        std::string bits = pawf::unpack_bitstring(val_ptr, ds.width);

        if (ds.width == 1) {
            out << bits << vcd_ids[top.sig_idx] << "\n";
        } else {
            out << "b" << bits << " " << vcd_ids[top.sig_idx] << "\n";
        }

        size_t next_idx = top.trans_idx + 1;
        if (next_idx < ds.timestamps.size()) {
            pq.push({ds.timestamps[next_idx], top.sig_idx, next_idx});
        }
    }

    out.flush();
    if (!out) {
        throw std::runtime_error("Error writing output VCD file: " + vcd_path);
    }
}

void print_usage(const char* prog) {
    std::cerr << "Usage: " << prog << " <input.pawf> <output.vcd>\n";
}

} // namespace

int main(int argc, char* argv[]) {
    if (argc == 2 && (std::string(argv[1]) == "-h" || std::string(argv[1]) == "--help")) {
        print_usage(argv[0]);
        return 0;
    }
    if (argc != 3) {
        print_usage(argv[0]);
        return 1;
    }

    try {
        convert_pawf_to_vcd(argv[1], argv[2]);
        return 0;
    } catch (const std::exception& ex) {
        std::cerr << "pawf2vcd error: " << ex.what() << "\n";
        return 1;
    }
}
