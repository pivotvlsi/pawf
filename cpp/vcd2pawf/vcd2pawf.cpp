#include "../pawf_common.h"

#include <algorithm>
#include <cctype>
#include <fstream>
#include <iostream>
#include <sstream>
#include <string>
#include <unordered_map>
#include <vector>

namespace {

struct SignalBuilder {
    pawf::SignalMeta meta;
    std::vector<uint8_t> stream;
    uint64_t last_time = 0;
};

std::string trim(const std::string& s) {
    size_t start = 0;
    while (start < s.size() && std::isspace(static_cast<unsigned char>(s[start]))) ++start;
    size_t end = s.size();
    while (end > start && std::isspace(static_cast<unsigned char>(s[end - 1]))) --end;
    return s.substr(start, end - start);
}

// Read next whitespace-delimited token from stream
bool next_token(std::istream& is, std::string& tok) {
    return static_cast<bool>(is >> tok);
}

// Read all tokens until "$end" and join with single spaces
std::string read_until_end(std::istream& is) {
    std::string tok;
    std::string result;
    while (next_token(is, tok)) {
        if (tok == "$end") break;
        if (!result.empty()) result += ' ';
        result += tok;
    }
    return result;
}

void append_transition(SignalBuilder& sb, uint64_t current_time, const std::string& bits) {
    if (current_time < sb.last_time) {
        throw std::runtime_error("Non-monotonic timestamp in VCD: " + std::to_string(current_time) +
                                 " < " + std::to_string(sb.last_time));
    }
    uint64_t delta_t = current_time - sb.last_time;
    sb.last_time = current_time;

    pawf::encode_leb128(delta_t, sb.stream);

    std::vector<uint8_t> packed;
    pawf::pack_bitstring(bits, sb.meta.width, packed);
    sb.stream.insert(sb.stream.end(), packed.begin(), packed.end());
    sb.meta.transition_count++;
}

void convert_vcd_to_pawf(const std::string& vcd_path, const std::string& pawf_path) {
    std::ifstream in(vcd_path, std::ios::binary);
    if (!in) {
        throw std::runtime_error("Failed to open input VCD file: " + vcd_path);
    }

    pawf::PawfMetadata meta;
    std::vector<SignalBuilder> signals;
    // Maps VCD identifier code -> list of signal indices (supports aliased $var entries)
    std::unordered_map<std::string, std::vector<size_t>> id_map;
    std::vector<std::string> scope_stack;

    bool in_definitions = true;
    uint64_t current_time = 0;
    std::string tok;

    while (next_token(in, tok)) {
        if (in_definitions) {
            if (tok == "$date") {
                meta.date = trim(read_until_end(in));
            } else if (tok == "$version") {
                read_until_end(in);
            } else if (tok == "$comment") {
                read_until_end(in);
            } else if (tok == "$timescale") {
                // Remove spaces between number and unit (e.g. "10 ps" -> "10ps")
                std::string raw_ts = read_until_end(in);
                std::string compact_ts;
                for (char c : raw_ts) {
                    if (!std::isspace(static_cast<unsigned char>(c))) compact_ts.push_back(c);
                }
                if (!compact_ts.empty()) meta.timescale = compact_ts;
            } else if (tok == "$scope") {
                std::string scope_type, scope_name;
                if (!next_token(in, scope_type) || !next_token(in, scope_name)) {
                    throw std::runtime_error("Malformed $scope in VCD");
                }
                read_until_end(in);
                if (scope_stack.empty()) {
                    meta.top_module = scope_name;
                }
                scope_stack.push_back(scope_name);
            } else if (tok == "$upscope") {
                read_until_end(in);
                if (!scope_stack.empty()) scope_stack.pop_back();
            } else if (tok == "$var") {
                // $var <type> <size> <identifier_code> <reference> [<bit_select>] $end
                std::string var_type, size_str, id_code, ref_name;
                if (!next_token(in, var_type) || !next_token(in, size_str) ||
                    !next_token(in, id_code) || !next_token(in, ref_name)) {
                    throw std::runtime_error("Malformed $var in VCD");
                }
                // Consume any optional bit-select (e.g. "[7:0]") until $end
                std::string rest = read_until_end(in);
                (void)rest;

                int width = std::stoi(size_str);
                if (width <= 0) width = 1;

                // Strip trailing bit-select if attached directly to ref_name (e.g. "data[7:0]")
                std::string clean_name = ref_name;
                size_t bracket_pos = clean_name.find('[');
                if (bracket_pos != std::string::npos && bracket_pos > 0) {
                    clean_name = clean_name.substr(0, bracket_pos);
                }

                std::string full_path;
                for (const auto& sc : scope_stack) {
                    full_path += sc + ".";
                }
                full_path += clean_name;

                SignalBuilder sb;
                sb.meta.id = static_cast<uint32_t>(signals.size());
                sb.meta.name = clean_name;
                sb.meta.path = full_path;
                sb.meta.width = width;

                size_t sig_idx = signals.size();
                signals.push_back(std::move(sb));
                id_map[id_code].push_back(sig_idx);
            } else if (tok == "$enddefinitions") {
                read_until_end(in);
                in_definitions = false;
            }
        } else {
            // Simulation value change section
            if (tok == "$comment") {
                read_until_end(in);
            } else if (tok == "$dumpvars" || tok == "$dumpon" || tok == "$dumpoff" ||
                       tok == "$dumpall" || tok == "$end") {
                continue;
            } else if (tok[0] == '#') {
                current_time = std::stoull(tok.substr(1));
            } else if (tok[0] == 'b' || tok[0] == 'B') {
                std::string bits = tok.substr(1);
                std::string id_code;
                if (!next_token(in, id_code)) {
                    throw std::runtime_error("Unexpected EOF after vector value");
                }
                auto it = id_map.find(id_code);
                if (it != id_map.end()) {
                    for (size_t idx : it->second) {
                        append_transition(signals[idx], current_time, bits);
                    }
                }
            } else if (tok[0] == 'r' || tok[0] == 'R') {
                // Real value: consume identifier and skip (PAWF is 4-state digital logic)
                std::string id_code;
                next_token(in, id_code);
            } else if (tok[0] == '0' || tok[0] == '1' ||
                       tok[0] == 'x' || tok[0] == 'X' ||
                       tok[0] == 'z' || tok[0] == 'Z') {
                std::string bits(1, tok[0]);
                std::string id_code = tok.substr(1);
                auto it = id_map.find(id_code);
                if (it != id_map.end()) {
                    for (size_t idx : it->second) {
                        append_transition(signals[idx], current_time, bits);
                    }
                }
            }
        }
    }

    // Build metadata and compute exact stream_offset values.
    // Because JSON length depends on the digit lengths of stream_offset values,
    // iterate until the serialized JSON length converges (typically 2 iterations).
    meta.signals.resize(signals.size());
    for (size_t i = 0; i < signals.size(); ++i) {
        meta.signals[i] = signals[i].meta;
        meta.signals[i].stream_bytes = signals[i].stream.size();
    }

    std::string json_str;
    uint64_t json_len = 0;
    for (int iter = 0; iter < 10; ++iter) {
        uint64_t offset = 16 + json_len;
        for (size_t i = 0; i < meta.signals.size(); ++i) {
            meta.signals[i].stream_offset = offset;
            offset += meta.signals[i].stream_bytes;
        }
        json_str = pawf::serialize_metadata_json(meta);
        if (json_str.size() == json_len) break;
        json_len = json_str.size();
    }

    // Write .pawf file
    std::ofstream out(pawf_path, std::ios::binary | std::ios::trunc);
    if (!out) {
        throw std::runtime_error("Failed to open output PAWF file: " + pawf_path);
    }

    // 1. Magic Header (16 bytes)
    out.write(pawf::MAGIC_HEADER, 8);
    pawf::write_u64_le(out, static_cast<uint64_t>(json_str.size()));

    // 2. JSON Metadata & Stream Directory
    out.write(json_str.data(), static_cast<std::streamsize>(json_str.size()));

    // 3. Independent Signal Stream Blocks
    for (const auto& sb : signals) {
        if (!sb.stream.empty()) {
            out.write(reinterpret_cast<const char*>(sb.stream.data()),
                      static_cast<std::streamsize>(sb.stream.size()));
        }
    }

    // 4. Footer (16 bytes)
    pawf::write_u64_le(out, 16ULL); // JSON Directory Offset is always 16
    out.write(pawf::MAGIC_FOOTER, 8);

    out.flush();
    if (!out) {
        throw std::runtime_error("Error writing output PAWF file: " + pawf_path);
    }
}

void print_usage(const char* prog) {
    std::cerr << "Usage: " << prog << " <input.vcd> <output.pawf>\n";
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
        convert_vcd_to_pawf(argv[1], argv[2]);
        return 0;
    } catch (const std::exception& ex) {
        std::cerr << "vcd2pawf error: " << ex.what() << "\n";
        return 1;
    }
}
