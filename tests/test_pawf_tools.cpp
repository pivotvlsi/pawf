#include "../cpp/pawf_common.h"
#include "../cpp/pawf_reader.h"

#include <cassert>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <map>
#include <sstream>
#include <string>
#include <vector>

namespace fs = std::filesystem;

namespace {

std::string g_vcd2pawf_bin;
std::string g_pawf2vcd_bin;
fs::path g_tmp_dir;
int g_passed = 0;
int g_failed = 0;

#define CHECK(cond, msg)                                                                           \
    do {                                                                                           \
        if (!(cond)) {                                                                             \
            std::cerr << "  [FAIL] " << (msg) << " (line " << __LINE__ << ")\n";                   \
            return false;                                                                          \
        }                                                                                          \
    } while (0)

void write_text_file(const fs::path& p, const std::string& content) {
    std::ofstream f(p, std::ios::binary | std::ios::trunc);
    f.write(content.data(), static_cast<std::streamsize>(content.size()));
}

int run_cmd(const std::string& bin, const fs::path& arg1, const fs::path& arg2) {
    std::string cmd = "\"" + bin + "\" \"" + arg1.string() + "\" \"" + arg2.string() + "\"";
#ifdef _WIN32
    // cmd.exe requires outer quotes when the command starts with a quote
    cmd = "\"" + cmd + "\" 2>NUL";
#else
    cmd += " 2>/dev/null";
#endif
    return std::system(cmd.c_str());
}

// Parse a VCD into a canonical map: signal_path -> list of (timestamp, full_width_bitstring)
struct ParsedVcd {
    std::string timescale;
    std::map<std::string, int> widths;
    std::map<std::string, std::vector<std::pair<uint64_t, std::string>>> traces;
};

ParsedVcd parse_vcd_canonical(const fs::path& vcd_path) {
    std::ifstream in(vcd_path, std::ios::binary);
    ParsedVcd res;
    std::map<std::string, std::vector<std::string>> id_to_paths;
    std::vector<std::string> scopes;
    bool in_defs = true;
    uint64_t cur_t = 0;
    std::string tok;

    auto read_until_end = [&]() {
        std::string t, acc;
        while (in >> t) {
            if (t == "$end") break;
            if (!acc.empty()) acc += ' ';
            acc += t;
        }
        return acc;
    };

    while (in >> tok) {
        if (in_defs) {
            if (tok == "$date" || tok == "$version" || tok == "$comment") {
                read_until_end();
            } else if (tok == "$timescale") {
                std::string raw = read_until_end();
                for (char c : raw) {
                    if (!std::isspace(static_cast<unsigned char>(c))) res.timescale.push_back(c);
                }
            } else if (tok == "$scope") {
                std::string st, sn;
                in >> st >> sn;
                read_until_end();
                scopes.push_back(sn);
            } else if (tok == "$upscope") {
                read_until_end();
                if (!scopes.empty()) scopes.pop_back();
            } else if (tok == "$var") {
                std::string vt, sz, id, ref;
                in >> vt >> sz >> id >> ref;
                read_until_end();
                int w = std::stoi(sz);
                size_t bp = ref.find('[');
                if (bp != std::string::npos && bp > 0) ref = ref.substr(0, bp);
                std::string path;
                for (const auto& s : scopes) path += s + ".";
                path += ref;
                res.widths[path] = w;
                res.traces[path]; // ensure key exists even if 0 transitions
                id_to_paths[id].push_back(path);
            } else if (tok == "$enddefinitions") {
                read_until_end();
                in_defs = false;
            }
        } else {
            if (tok == "$comment") {
                read_until_end();
            } else if (tok == "$dumpvars" || tok == "$dumpon" || tok == "$dumpoff" ||
                       tok == "$dumpall" || tok == "$end") {
                continue;
            } else if (tok[0] == '#') {
                cur_t = std::stoull(tok.substr(1));
            } else if (tok[0] == 'b' || tok[0] == 'B') {
                std::string bits = tok.substr(1);
                std::string id;
                in >> id;
                for (const auto& path : id_to_paths[id]) {
                    int w = res.widths[path];
                    std::vector<uint8_t> packed;
                    pawf::pack_bitstring(bits, w, packed);
                    res.traces[path].push_back({cur_t, pawf::unpack_bitstring(packed.data(), w)});
                }
            } else if (tok[0] == 'r' || tok[0] == 'R') {
                std::string id;
                in >> id;
            } else if (tok[0] == '0' || tok[0] == '1' || tok[0] == 'x' || tok[0] == 'X' ||
                       tok[0] == 'z' || tok[0] == 'Z') {
                std::string bits(1, tok[0]);
                std::string id = tok.substr(1);
                for (const auto& path : id_to_paths[id]) {
                    int w = res.widths[path];
                    std::vector<uint8_t> packed;
                    pawf::pack_bitstring(bits, w, packed);
                    res.traces[path].push_back({cur_t, pawf::unpack_bitstring(packed.data(), w)});
                }
            }
        }
    }
    return res;
}

bool verify_roundtrip(const std::string& name, const std::string& vcd_content) {
    fs::path in_vcd = g_tmp_dir / (name + "_in.vcd");
    fs::path mid_pawf = g_tmp_dir / (name + ".pawf");
    fs::path out_vcd = g_tmp_dir / (name + "_out.vcd");

    write_text_file(in_vcd, vcd_content);

    int rc1 = run_cmd(g_vcd2pawf_bin, in_vcd, mid_pawf);
    CHECK(rc1 == 0, "vcd2pawf exited non-zero");

    int rc2 = run_cmd(g_pawf2vcd_bin, mid_pawf, out_vcd);
    CHECK(rc2 == 0, "pawf2vcd exited non-zero");

    ParsedVcd orig = parse_vcd_canonical(in_vcd);
    ParsedVcd round = parse_vcd_canonical(out_vcd);

    CHECK(orig.widths == round.widths, "Signal widths/paths mismatch after round-trip");
    CHECK(orig.traces == round.traces, "Signal traces mismatch after round-trip");
    if (!orig.timescale.empty()) {
        CHECK(orig.timescale == round.timescale, "Timescale mismatch after round-trip");
    }
    return true;
}

// --- Test Cases ---

bool test_basic_4state_and_dumpvars() {
    std::string vcd = R"VCD(
$date 2026-11-16T22:20:00Z $end
$version TestSim 1.0 $end
$timescale 1ns $end
$scope module test_top $end
$var wire 1 ! clk $end
$var wire 1 " rst_n $end
$var reg 8 # data [7:0] $end
$upscope $end
$enddefinitions $end
$dumpvars
0!
x"
b00000000 #
$end
#5
1!
0"
b1010xz01 #
#10
0!
1"
bXZ1001xz #
#15
z!
)VCD";
    return verify_roundtrip("basic_4state", vcd);
}

bool test_vcd_left_extension_rules() {
    std::string vcd = R"VCD(
$timescale 10ps $end
$scope module top $end
$var wire 8 a bus8 $end
$var wire 5 b bus5 $end
$upscope $end
$enddefinitions $end
#0
b0 a
b1 b
#10
b1 a
bx b
#20
bx10 a
bz01 b
#30
bZ a
bX1 b
#40
b10110011 a
b10101 b
)VCD";
    CHECK(verify_roundtrip("left_ext", vcd), "left-extension roundtrip failed");

    // Also verify exact unpacked values
    ParsedVcd parsed = parse_vcd_canonical(g_tmp_dir / "left_ext_out.vcd");
    CHECK(parsed.traces["top.bus8"][0].second == "00000000", "b0 -> 00000000");
    CHECK(parsed.traces["top.bus8"][1].second == "00000001", "b1 -> 00000001");
    CHECK(parsed.traces["top.bus8"][2].second == "xxxxxx10", "bx10 -> xxxxxx10");
    CHECK(parsed.traces["top.bus8"][3].second == "zzzzzzzz", "bZ -> zzzzzzzz");
    CHECK(parsed.traces["top.bus5"][2].second == "zzz01", "bz01 -> zzz01");
    CHECK(parsed.traces["top.bus5"][3].second == "xxxx1", "bX1 -> xxxx1");
    return true;
}

bool test_bit_width_boundaries_and_wide_buses() {
    std::string vcd =
        "$timescale 1ns $end\n"
        "$scope module widths $end\n"
        "$var wire 1 a w1 $end\n"
        "$var wire 4 b w4 $end\n"
        "$var wire 5 c w5 $end\n"
        "$var wire 8 d w8 $end\n"
        "$var wire 9 e w9 $end\n"
        "$var wire 32 f w32 $end\n"
        "$var wire 64 g w64 $end\n"
        "$var wire 130 h w130 $end\n"
        "$upscope $end\n"
        "$enddefinitions $end\n"
        "#0\n"
        "1a\n"
        "b10xz b\n"
        "b1z0x1 c\n"
        "b1100xxzz d\n"
        "b101010101 e\n"
        "b1111000010100101xxxxzzzz00111100 f\n"
        "b10101010101010101111000011110000xxxxzzzz010101011100110000110011 g\n"
        "b10" + std::string(64, '1') + std::string(32, 'x') + std::string(32, 'z') + " h\n"
        "#100\n"
        "0a\n"
        "b0101 b\n"
        "b00000 c\n"
        "b00000000 d\n"
        "b000000000 e\n"
        "b0 f\n"
        "bx g\n"
        "bz h\n";
    return verify_roundtrip("bit_widths", vcd);
}

bool test_large_64bit_timestamps_and_leb128() {
    std::string vcd = R"VCD(
$timescale 1fs $end
$scope module ts $end
$var wire 1 ! clk $end
$upscope $end
$enddefinitions $end
#0
0!
#127
1!
#255
0!
#16639
1!
#1000000000000
0!
#1000000000000
1!
#18446744073709551610
0!
)VCD";
    return verify_roundtrip("large_ts", vcd);
}

bool test_nonzero_start_and_same_timestamp_events() {
    std::string vcd = R"VCD(
$timescale 1ns $end
$scope module t $end
$var wire 1 ! a $end
$var wire 1 " b $end
$upscope $end
$enddefinitions $end
#500
0!
1"
1!
#500
0"
#501
x!
z"
)VCD";
    return verify_roundtrip("same_ts", vcd);
}

bool test_signal_aliasing_and_deep_hierarchy() {
    std::string vcd = R"VCD(
$timescale 1ns $end
$scope module soc $end
$var wire 1 ! clk $end
$scope module cpu $end
$scope module alu $end
$var wire 1 ! alu_clk $end
$var wire 4 " op[3:0] $end
$upscope $end
$upscope $end
$scope module mem $end
$var wire 1 ! mem_clk $end
$var wire 4 " mem_op [3:0] $end
$upscope $end
$upscope $end
$enddefinitions $end
#0
0!
b0011 "
#10
1!
b1100 "
#20
0!
bxz10 "
)VCD";
    return verify_roundtrip("aliasing_hier", vcd);
}

bool test_zero_transition_and_empty_vcd() {
    std::string vcd_zero_trans = R"VCD(
$timescale 1ns $end
$scope module top $end
$var wire 1 ! never_changes $end
$var wire 8 " active $end
$upscope $end
$enddefinitions $end
#0
b10101010 "
)VCD";
    CHECK(verify_roundtrip("zero_trans", vcd_zero_trans), "zero-transition signal failed");

    std::string vcd_empty = R"VCD(
$timescale 1ns $end
$enddefinitions $end
)VCD";
    CHECK(verify_roundtrip("empty_vcd", vcd_empty), "empty VCD failed");
    return true;
}

bool test_many_signals_multichar_vcd_ids() {
    std::ostringstream oss;
    oss << "$timescale 1ns $end\n$scope module big $end\n";
    const int N = 150; // > 94 forces 2-character VCD IDs in pawf2vcd
    for (int i = 0; i < N; ++i) {
        oss << "$var wire 1 s" << i << " sig_" << i << " $end\n";
    }
    oss << "$upscope $end\n$enddefinitions $end\n#0\n";
    for (int i = 0; i < N; ++i) {
        oss << (i % 2) << "s" << i << "\n";
    }
    oss << "#10\n";
    for (int i = 0; i < N; ++i) {
        oss << ((i + 1) % 2) << "s" << i << "\n";
    }
    return verify_roundtrip("many_signals", oss.str());
}

bool test_crlf_comments_multiline_timescale_and_reals() {
    std::string vcd =
        "$comment\r\n  Header comment\r\n$end\r\n"
        "$timescale\r\n  100 ps\r\n$end\r\n"
        "$scope module crlf_top $end\r\n"
        "$var wire 1 ! a $end\r\n"
        "$var real 64 $ voltage $end\r\n"
        "$upscope $end\r\n"
        "$enddefinitions $end\r\n"
        "$comment body comment $end\r\n"
        "$dumpall\r\n0!\r\nr1.25 $\r\n$end\r\n"
        "$dumpoff\r\n$end\r\n"
        "$dumpon\r\n$end\r\n"
        "#10\r\n1!\r\nR3.30 $\r\n";
    return verify_roundtrip("crlf_reals", vcd);
}

bool test_binary_layout_and_pawf_reader_compatibility() {
    fs::path pawf_file = g_tmp_dir / "basic_4state.pawf";
    std::ifstream in(pawf_file, std::ios::binary | std::ios::ate);
    CHECK(static_cast<bool>(in), "basic_4state.pawf missing");
    std::streamsize sz = in.tellg();
    CHECK(sz >= 32, "PAWF file too small");
    in.seekg(0, std::ios::beg);
    std::vector<uint8_t> buf(static_cast<size_t>(sz));
    in.read(reinterpret_cast<char*>(buf.data()), sz);

    // Check magic header
    CHECK(std::memcmp(buf.data(), pawf::MAGIC_HEADER, 8) == 0, "Magic header mismatch");
    uint64_t json_len = pawf::read_u64_le(buf.data() + 8);

    // Check footer
    uint64_t json_off = pawf::read_u64_le(buf.data() + sz - 16);
    CHECK(json_off == 16, "Footer JSON offset must be 16");
    CHECK(std::memcmp(buf.data() + sz - 8, pawf::MAGIC_FOOTER, 8) == 0, "PAWF_EOF footer mismatch");

    // Parse JSON and decode using reference PawfSignalDecoder from cpp/pawf_reader.h
    std::string json_str(reinterpret_cast<const char*>(buf.data() + json_off),
                         static_cast<size_t>(json_len));
    pawf::PawfMetadata meta = pawf::parse_metadata_json(json_str);
    CHECK(meta.signals.size() == 3, "Expected 3 signals in basic_4state.pawf");

    // Decode clk (signal 0) using PawfSignalDecoder::decode_stream
    const auto& clk = meta.signals[0];
    std::vector<uint64_t> ts;
    std::vector<uint8_t> vals;
    PawfSignalDecoder::decode_stream(buf.data() + clk.stream_offset,
                                     static_cast<size_t>(clk.stream_bytes),
                                     clk.width, ts, vals);
    CHECK(ts.size() == 4, "Expected 4 transitions for clk");
    CHECK(ts[0] == 0 && ts[1] == 5 && ts[2] == 10 && ts[3] == 15, "clk timestamps mismatch");
    CHECK(PawfSignalDecoder::find_transition_index(ts, 7) == 1, "find_transition_index(7) should be 1");
    CHECK(PawfSignalDecoder::find_transition_index(ts, 15) == 3, "find_transition_index(15) should be 3");
    return true;
}

bool test_error_handling_and_corrupted_inputs() {
    fs::path missing = g_tmp_dir / "does_not_exist.vcd";
    fs::path out_dummy = g_tmp_dir / "dummy.out";

    // 1. Missing input file
    CHECK(run_cmd(g_vcd2pawf_bin, missing, out_dummy) != 0, "vcd2pawf should fail on missing file");
    CHECK(run_cmd(g_pawf2vcd_bin, missing, out_dummy) != 0, "pawf2vcd should fail on missing file");

    // 2. Truncated PAWF (< 32 bytes)
    fs::path trunc_pawf = g_tmp_dir / "trunc.pawf";
    write_text_file(trunc_pawf, "PAWF\x01\x00\x00\x00short");
    CHECK(run_cmd(g_pawf2vcd_bin, trunc_pawf, out_dummy) != 0, "pawf2vcd should fail on truncated file");

    // 3. Bad magic header
    fs::path bad_magic = g_tmp_dir / "bad_magic.pawf";
    std::string bad_magic_data(40, '\0');
    std::memcpy(bad_magic_data.data(), "XXXX\x01\x00\x00\x00", 8);
    std::memcpy(bad_magic_data.data() + 32, "PAWF_EOF", 8);
    write_text_file(bad_magic, bad_magic_data);
    CHECK(run_cmd(g_pawf2vcd_bin, bad_magic, out_dummy) != 0, "pawf2vcd should fail on bad magic");

    // 4. Bad EOF footer
    fs::path bad_eof = g_tmp_dir / "bad_eof.pawf";
    std::string bad_eof_data(40, '\0');
    std::memcpy(bad_eof_data.data(), "PAWF\x01\x00\x00\x00", 8);
    std::memcpy(bad_eof_data.data() + 32, "BAD_EOF!", 8);
    write_text_file(bad_eof, bad_eof_data);
    CHECK(run_cmd(g_pawf2vcd_bin, bad_eof, out_dummy) != 0, "pawf2vcd should fail on bad footer");

    // 5. Non-monotonic VCD timestamps
    fs::path non_mono = g_tmp_dir / "non_mono.vcd";
    write_text_file(non_mono,
                    "$timescale 1ns $end\n$scope module t $end\n$var wire 1 ! a $end\n"
                    "$upscope $end\n$enddefinitions $end\n#20\n1!\n#10\n0!\n");
    CHECK(run_cmd(g_vcd2pawf_bin, non_mono, out_dummy) != 0,
          "vcd2pawf should fail on non-monotonic timestamps");

    return true;
}

void run_test(const std::string& name, bool (*fn)()) {
    std::cout << "[RUN ] " << name << "\n";
    if (fn()) {
        std::cout << "[PASS] " << name << "\n";
        ++g_passed;
    } else {
        std::cout << "[FAIL] " << name << "\n";
        ++g_failed;
    }
}

} // namespace

int main(int argc, char* argv[]) {
    if (argc < 3) {
        std::cerr << "Usage: " << argv[0] << " <vcd2pawf_bin> <pawf2vcd_bin>\n";
        return 1;
    }
    g_vcd2pawf_bin = argv[1];
    g_pawf2vcd_bin = argv[2];
    g_tmp_dir = fs::path("tests") / "tmp_artifacts";
    fs::create_directories(g_tmp_dir);

    run_test("basic_4state_and_dumpvars", test_basic_4state_and_dumpvars);
    run_test("vcd_left_extension_rules", test_vcd_left_extension_rules);
    run_test("bit_width_boundaries_and_wide_buses", test_bit_width_boundaries_and_wide_buses);
    run_test("large_64bit_timestamps_and_leb128", test_large_64bit_timestamps_and_leb128);
    run_test("nonzero_start_and_same_timestamp_events", test_nonzero_start_and_same_timestamp_events);
    run_test("signal_aliasing_and_deep_hierarchy", test_signal_aliasing_and_deep_hierarchy);
    run_test("zero_transition_and_empty_vcd", test_zero_transition_and_empty_vcd);
    run_test("many_signals_multichar_vcd_ids", test_many_signals_multichar_vcd_ids);
    run_test("crlf_comments_multiline_timescale_and_reals", test_crlf_comments_multiline_timescale_and_reals);
    run_test("binary_layout_and_pawf_reader_compatibility", test_binary_layout_and_pawf_reader_compatibility);
    run_test("error_handling_and_corrupted_inputs", test_error_handling_and_corrupted_inputs);

    // Clean up temporary test artifacts
    std::error_code ec;
    fs::remove_all(g_tmp_dir, ec);

    std::cout << "\nSummary: " << g_passed << " passed, " << g_failed << " failed.\n";
    return g_failed == 0 ? 0 : 1;
}
