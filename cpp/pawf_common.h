#pragma once

#include <cstdint>
#include <cstring>
#include <fstream>
#include <map>
#include <sstream>
#include <stdexcept>
#include <string>
#include <vector>

namespace pawf {

constexpr char MAGIC_HEADER[8] = {'P', 'A', 'W', 'F', '\x01', '\x00', '\x00', '\x00'};
constexpr char MAGIC_FOOTER[8] = {'P', 'A', 'W', 'F', '_', 'E', 'O', 'F'};

struct SignalMeta {
    uint32_t id = 0;
    std::string name;
    std::string path;
    int width = 1;
    uint64_t stream_offset = 0;
    uint64_t stream_bytes = 0;
    uint64_t transition_count = 0;
};

struct PawfMetadata {
    std::string pawf_version = "1.0";
    std::string timescale = "1ns";
    std::string top_module = "top";
    std::string date;
    std::vector<SignalMeta> signals;
};

inline int value_byte_count(int width) {
    return (2 * width + 7) / 8;
}

inline uint8_t char_to_2bit(char c) {
    switch (c) {
        case '0': return 0;
        case '1': return 1;
        case 'x':
        case 'X': return 2;
        case 'z':
        case 'Z': return 3;
        default:  return 2; // unknown defaults to 'x'
    }
}

inline char twobit_to_char(uint8_t v) {
    switch (v & 0x03) {
        case 0: return '0';
        case 1: return '1';
        case 2: return 'x';
        case 3: return 'z';
        default: return 'x';
    }
}

// Pack a Verilog bitstring (MSB-first, e.g. "10xz") into 2-bit IEEE 1364 packed bytes.
// Applies IEEE 1364 VCD left-extension rules when bits.size() < width:
//   - If MSB is '0' or '1', left-extend with '0'
//   - If MSB is 'x'/'X', left-extend with 'x'
//   - If MSB is 'z'/'Z', left-extend with 'z'
// Bit 0 (LSB) is stored in byte 0, bits [1:0]; bit i in byte (i/4), bits [(i%4)*2 +: 2].
inline void pack_bitstring(const std::string& bits, int width, std::vector<uint8_t>& out) {
    int nbytes = value_byte_count(width);
    out.assign(static_cast<size_t>(nbytes), 0);
    if (width <= 0) return;

    char ext_char = '0';
    if (!bits.empty()) {
        char msb = bits[0];
        if (msb == 'x' || msb == 'X') ext_char = 'x';
        else if (msb == 'z' || msb == 'Z') ext_char = 'z';
        else ext_char = '0';
    }

    size_t len = bits.size();
    for (int bit_idx = 0; bit_idx < width; ++bit_idx) {
        // bit_idx = 0 is LSB (rightmost character of bits)
        char c = ext_char;
        if (static_cast<size_t>(bit_idx) < len) {
            c = bits[len - 1 - static_cast<size_t>(bit_idx)];
        }
        uint8_t code = char_to_2bit(c);
        out[static_cast<size_t>(bit_idx / 4)] |= static_cast<uint8_t>(code << ((bit_idx % 4) * 2));
    }
}

// Unpack 2-bit IEEE 1364 packed bytes into an MSB-first Verilog bitstring of length `width`.
inline std::string unpack_bitstring(const uint8_t* data, int width) {
    if (width <= 0) return "";
    std::string res(static_cast<size_t>(width), '0');
    for (int bit_idx = 0; bit_idx < width; ++bit_idx) {
        uint8_t byte = data[bit_idx / 4];
        uint8_t code = (byte >> ((bit_idx % 4) * 2)) & 0x03;
        res[static_cast<size_t>(width - 1 - bit_idx)] = twobit_to_char(code);
    }
    return res;
}

inline void encode_leb128(uint64_t val, std::vector<uint8_t>& out) {
    while (val >= 0x80) {
        out.push_back(static_cast<uint8_t>((val & 0x7F) | 0x80));
        val >>= 7;
    }
    out.push_back(static_cast<uint8_t>(val & 0x7F));
}

inline uint64_t decode_leb128(const uint8_t*& ptr, const uint8_t* end) {
    uint64_t result = 0;
    int shift = 0;
    while (true) {
        if (ptr >= end) {
            throw std::runtime_error("Unexpected EOF while decoding LEB128 varint");
        }
        uint8_t byte = *ptr++;
        if (shift >= 64) {
            throw std::runtime_error("LEB128 varint overflow (>64 bits)");
        }
        result |= static_cast<uint64_t>(byte & 0x7F) << shift;
        if ((byte & 0x80) == 0) break;
        shift += 7;
    }
    return result;
}

inline void write_u64_le(std::ostream& os, uint64_t v) {
    uint8_t buf[8];
    for (int i = 0; i < 8; ++i) {
        buf[i] = static_cast<uint8_t>((v >> (i * 8)) & 0xFF);
    }
    os.write(reinterpret_cast<const char*>(buf), 8);
}

inline uint64_t read_u64_le(const uint8_t* buf) {
    uint64_t v = 0;
    for (int i = 0; i < 8; ++i) {
        v |= static_cast<uint64_t>(buf[i]) << (i * 8);
    }
    return v;
}

inline std::string json_escape(const std::string& s) {
    std::string out;
    out.reserve(s.size() + 8);
    for (unsigned char c : s) {
        switch (c) {
            case '"':  out += "\\\""; break;
            case '\\': out += "\\\\"; break;
            case '\b': out += "\\b"; break;
            case '\f': out += "\\f"; break;
            case '\n': out += "\\n"; break;
            case '\r': out += "\\r"; break;
            case '\t': out += "\\t"; break;
            default:
                if (c < 0x20) {
                    char buf[8];
                    std::snprintf(buf, sizeof(buf), "\\u%04x", c);
                    out += buf;
                } else {
                    out.push_back(static_cast<char>(c));
                }
        }
    }
    return out;
}

inline std::string serialize_metadata_json(const PawfMetadata& meta) {
    std::ostringstream oss;
    oss << "{\n";
    oss << "  \"pawf_version\": \"" << json_escape(meta.pawf_version) << "\",\n";
    oss << "  \"timescale\": \"" << json_escape(meta.timescale) << "\",\n";
    oss << "  \"top_module\": \"" << json_escape(meta.top_module) << "\",\n";
    oss << "  \"date\": \"" << json_escape(meta.date) << "\",\n";
    oss << "  \"signals\": [\n";
    for (size_t i = 0; i < meta.signals.size(); ++i) {
        const auto& s = meta.signals[i];
        oss << "    {\n";
        oss << "      \"id\": " << s.id << ",\n";
        oss << "      \"name\": \"" << json_escape(s.name) << "\",\n";
        oss << "      \"path\": \"" << json_escape(s.path) << "\",\n";
        oss << "      \"width\": " << s.width << ",\n";
        oss << "      \"stream_offset\": " << s.stream_offset << ",\n";
        oss << "      \"stream_bytes\": " << s.stream_bytes << ",\n";
        oss << "      \"transition_count\": " << s.transition_count << "\n";
        oss << "    }" << (i + 1 < meta.signals.size() ? "," : "") << "\n";
    }
    oss << "  ]\n";
    oss << "}\n";
    return oss.str();
}

// Minimal self-contained JSON parser for PAWF Directory Header
struct JsonValue {
    enum Type { Null, Bool, Number, String, Array, Object } type = Null;
    bool bool_val = false;
    uint64_t uint_val = 0;
    int64_t int_val = 0;
    std::string str_val;
    std::vector<JsonValue> arr_val;
    std::map<std::string, JsonValue> obj_val;

    const JsonValue* get(const std::string& key) const {
        if (type != Object) return nullptr;
        auto it = obj_val.find(key);
        return (it != obj_val.end()) ? &it->second : nullptr;
    }
};

class JsonParser {
public:
    explicit JsonParser(const std::string& text) : src_(text), pos_(0) {}

    JsonValue parse() {
        skip_ws();
        JsonValue v = parse_value();
        skip_ws();
        return v;
    }

private:
    const std::string& src_;
    size_t pos_;

    void skip_ws() {
        while (pos_ < src_.size() &&
               (src_[pos_] == ' ' || src_[pos_] == '\t' || src_[pos_] == '\n' || src_[pos_] == '\r')) {
            ++pos_;
        }
    }

    char peek() const {
        if (pos_ >= src_.size()) throw std::runtime_error("Unexpected end of JSON");
        return src_[pos_];
    }

    JsonValue parse_value() {
        skip_ws();
        char c = peek();
        if (c == '{') return parse_object();
        if (c == '[') return parse_array();
        if (c == '"') return parse_string_val();
        if (c == 't' || c == 'f') return parse_bool();
        if (c == 'n') return parse_null();
        if (c == '-' || (c >= '0' && c <= '9')) return parse_number();
        throw std::runtime_error(std::string("Unexpected JSON character: ") + c);
    }

    JsonValue parse_object() {
        JsonValue v;
        v.type = JsonValue::Object;
        ++pos_; // '{'
        skip_ws();
        if (peek() == '}') {
            ++pos_;
            return v;
        }
        while (true) {
            skip_ws();
            std::string key = parse_string();
            skip_ws();
            if (peek() != ':') throw std::runtime_error("Expected ':' in JSON object");
            ++pos_;
            v.obj_val[key] = parse_value();
            skip_ws();
            char c = peek();
            if (c == '}') {
                ++pos_;
                break;
            }
            if (c != ',') throw std::runtime_error("Expected ',' or '}' in JSON object");
            ++pos_;
        }
        return v;
    }

    JsonValue parse_array() {
        JsonValue v;
        v.type = JsonValue::Array;
        ++pos_; // '['
        skip_ws();
        if (peek() == ']') {
            ++pos_;
            return v;
        }
        while (true) {
            v.arr_val.push_back(parse_value());
            skip_ws();
            char c = peek();
            if (c == ']') {
                ++pos_;
                break;
            }
            if (c != ',') throw std::runtime_error("Expected ',' or ']' in JSON array");
            ++pos_;
        }
        return v;
    }

    std::string parse_string() {
        if (peek() != '"') throw std::runtime_error("Expected '\"' for JSON string");
        ++pos_;
        std::string out;
        while (pos_ < src_.size()) {
            char c = src_[pos_++];
            if (c == '"') return out;
            if (c == '\\') {
                if (pos_ >= src_.size()) throw std::runtime_error("Unterminated escape in JSON string");
                char esc = src_[pos_++];
                switch (esc) {
                    case '"':  out.push_back('"'); break;
                    case '\\': out.push_back('\\'); break;
                    case '/':  out.push_back('/'); break;
                    case 'b':  out.push_back('\b'); break;
                    case 'f':  out.push_back('\f'); break;
                    case 'n':  out.push_back('\n'); break;
                    case 'r':  out.push_back('\r'); break;
                    case 't':  out.push_back('\t'); break;
                    case 'u': {
                        if (pos_ + 4 > src_.size()) throw std::runtime_error("Invalid \\u escape");
                        unsigned int code = std::stoul(src_.substr(pos_, 4), nullptr, 16);
                        pos_ += 4;
                        if (code < 0x80) out.push_back(static_cast<char>(code));
                        else out.push_back('?');
                        break;
                    }
                    default: out.push_back(esc); break;
                }
            } else {
                out.push_back(c);
            }
        }
        throw std::runtime_error("Unterminated JSON string");
    }

    JsonValue parse_string_val() {
        JsonValue v;
        v.type = JsonValue::String;
        v.str_val = parse_string();
        return v;
    }

    JsonValue parse_number() {
        JsonValue v;
        v.type = JsonValue::Number;
        size_t start = pos_;
        if (src_[pos_] == '-') ++pos_;
        while (pos_ < src_.size() && ((src_[pos_] >= '0' && src_[pos_] <= '9') ||
                                      src_[pos_] == '.' || src_[pos_] == 'e' || src_[pos_] == 'E' ||
                                      src_[pos_] == '+' || src_[pos_] == '-')) {
            ++pos_;
        }
        std::string num_str = src_.substr(start, pos_ - start);
        if (!num_str.empty() && num_str[0] == '-') {
            v.int_val = std::stoll(num_str);
            v.uint_val = static_cast<uint64_t>(v.int_val);
        } else {
            v.uint_val = std::stoull(num_str);
            v.int_val = static_cast<int64_t>(v.uint_val);
        }
        return v;
    }

    JsonValue parse_bool() {
        JsonValue v;
        v.type = JsonValue::Bool;
        if (src_.compare(pos_, 4, "true") == 0) {
            v.bool_val = true;
            pos_ += 4;
            return v;
        }
        if (src_.compare(pos_, 5, "false") == 0) {
            v.bool_val = false;
            pos_ += 5;
            return v;
        }
        throw std::runtime_error("Invalid JSON boolean");
    }

    JsonValue parse_null() {
        if (src_.compare(pos_, 4, "null") == 0) {
            pos_ += 4;
            return JsonValue{};
        }
        throw std::runtime_error("Invalid JSON null");
    }
};

inline PawfMetadata parse_metadata_json(const std::string& json_str) {
    JsonParser parser(json_str);
    JsonValue root = parser.parse();
    if (root.type != JsonValue::Object) {
        throw std::runtime_error("PAWF JSON directory root is not an object");
    }

    PawfMetadata meta;
    if (auto* v = root.get("pawf_version"); v && v->type == JsonValue::String) meta.pawf_version = v->str_val;
    if (auto* v = root.get("timescale"); v && v->type == JsonValue::String) meta.timescale = v->str_val;
    if (auto* v = root.get("top_module"); v && v->type == JsonValue::String) meta.top_module = v->str_val;
    if (auto* v = root.get("date"); v && v->type == JsonValue::String) meta.date = v->str_val;

    // Optional scope table support (Spec Section 9.4)
    std::vector<std::string> scopes;
    if (auto* sc = root.get("scopes"); sc && sc->type == JsonValue::Array) {
        for (const auto& item : sc->arr_val) {
            if (item.type == JsonValue::String) scopes.push_back(item.str_val);
        }
    }

    if (auto* sigs = root.get("signals"); sigs && sigs->type == JsonValue::Array) {
        for (const auto& s : sigs->arr_val) {
            if (s.type != JsonValue::Object) continue;
            SignalMeta sm;
            if (auto* v = s.get("id")) sm.id = static_cast<uint32_t>(v->uint_val);
            if (auto* v = s.get("name")) sm.name = v->str_val;
            if (auto* v = s.get("path")) sm.path = v->str_val;
            if (sm.path.empty()) {
                if (auto* sid = s.get("scope_id"); sid && sid->uint_val < scopes.size()) {
                    sm.path = scopes[sid->uint_val] + "." + sm.name;
                } else {
                    sm.path = sm.name;
                }
            }
            if (auto* v = s.get("width")) sm.width = static_cast<int>(v->int_val);
            if (auto* v = s.get("stream_offset")) sm.stream_offset = v->uint_val;
            if (auto* v = s.get("stream_bytes")) sm.stream_bytes = v->uint_val;
            if (auto* v = s.get("transition_count")) sm.transition_count = v->uint_val;
            meta.signals.push_back(std::move(sm));
        }
    }
    return meta;
}

} // namespace pawf
