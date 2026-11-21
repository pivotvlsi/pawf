#pragma once
#include <iostream>
#include <fstream>
#include <vector>
#include <cstdint>
#include <string>
#include <filesystem>

namespace fs = std::filesystem;

class PawfsSpooler {
private:
    std::string bundle_dir;
    struct SignalSpool {
        uint32_t id;
        std::string name;
        std::string path;
        int width;
        std::ofstream stream_file;
        size_t stream_bytes = 0;
        size_t transition_count = 0;
        uint64_t last_time = 0;
    };
    std::vector<SignalSpool> signals;

public:
    void init(const std::string& prefix, const std::vector<std::pair<std::string, int>>& sig_defs) {
        bundle_dir = prefix + ".pawfs";
        fs::create_directories(bundle_dir);

        signals.resize(sig_defs.size());
        for (size_t i = 0; i < sig_defs.size(); ++i) {
            signals[i].id = static_cast<uint32_t>(i);
            signals[i].path = sig_defs[i].first;
            signals[i].width = sig_defs[i].second;
            std::string filename = bundle_dir + "/sig_" + std::to_string(i) + ".bin";
            signals[i].stream_file.open(filename, std::ios::binary);
        }
    }

    void record_transition(uint32_t sig_id, uint64_t current_time, const uint8_t* packed_val, size_t val_bytes) {
        auto& sig = signals[sig_id];
        uint64_t delta_t = current_time - sig.last_time;
        sig.last_time = current_time;

        // 1. Write LEB128 Varint Delta-T
        while (delta_t >= 0x80) {
            uint8_t byte = static_cast<uint8_t>((delta_t & 0x7F) | 0x80);
            sig.stream_file.write(reinterpret_cast<const char*>(&byte), 1);
            sig.stream_bytes++;
            delta_t >>= 7;
        }
        uint8_t last_byte = static_cast<uint8_t>(delta_t & 0x7F);
        sig.stream_file.write(reinterpret_cast<const char*>(&last_byte), 1);
        sig.stream_bytes++;

        // 2. Write Packed Value Bytes
        sig.stream_file.write(reinterpret_cast<const char*>(packed_val), val_bytes);
        sig.stream_bytes += val_bytes;
        sig.transition_count++;
    }

    void flush_checkpoint(uint64_t current_sim_time) {
        for (auto& sig : signals) {
            sig.stream_file.flush();
        }

        std::string manifest_path = bundle_dir + "/manifest.json";
        std::ofstream mf(manifest_path);
        mf << "{\n  \"pawfs_version\": \"1.0\",\n";
        mf << "  \"sim_time_current\": " << current_sim_time << ",\n";
        mf << "  \"is_simulation_active\": true,\n  \"signals\": [\n";

        for (size_t i = 0; i < signals.size(); ++i) {
            const auto& s = signals[i];
            mf << "    {\"id\": " << s.id << ", \"path\": \"" << s.path << "\", "
               << "\"width\": " << s.width << ", \"file\": \"sig_" << s.id << ".bin\", "
               << "\"stream_bytes\": " << s.stream_bytes << ", "
               << "\"transition_count\": " << s.transition_count << "}"
               << (i + 1 < signals.size() ? ",\n" : "\n");
        }
        mf << "  ]\n}\n";
        mf.close();
    }
};
