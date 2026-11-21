#pragma once
#include <iostream>
#include <fstream>
#include <vector>
#include <cstdint>
#include <string>
#include <algorithm>

struct PawfSignalTransition {
    uint64_t timestamp;
    std::vector<uint8_t> value;
};

class PawfSignalDecoder {
public:
    // Decodes a single signal's compressed stream into flat parallel arrays
    static void decode_stream(const uint8_t* stream_data, size_t stream_bytes, int width,
                              std::vector<uint64_t>& out_timestamps,
                              std::vector<uint8_t>& out_values) {
        const uint8_t* ptr = stream_data;
        const uint8_t* end = stream_data + stream_bytes;
        int val_bytes = (2 * width + 7) / 8;

        uint64_t current_time = 0;
        out_timestamps.clear();
        out_values.clear();

        while (ptr < end) {
            // 1. Decode LEB128 Varint Delta-T
            uint64_t delta_t = 0;
            int shift = 0;
            while (true) {
                uint8_t byte = *ptr++;
                delta_t |= static_cast<uint64_t>(byte & 0x7F) << shift;
                if ((byte & 0x80) == 0) break;
                shift += 7;
            }

            // 2. Accumulate absolute timestamp
            current_time += delta_t;
            out_timestamps.push_back(current_time);

            // 3. Extract packed value bytes
            for (int b = 0; b < val_bytes; ++b) {
                out_values.push_back(*ptr++);
            }
        }
    }

    // Creates / saves a flat decoded temp file (.pawfc) for instant random access
    static void save_temp_cache(const std::string& temp_filename,
                                const std::vector<uint64_t>& timestamps,
                                const std::vector<uint8_t>& values) {
        std::ofstream cache_file(temp_filename, std::ios::binary);
        uint64_t count = timestamps.size();
        cache_file.write(reinterpret_cast<const char*>(&count), sizeof(count));
        cache_file.write(reinterpret_cast<const char*>(timestamps.data()), count * sizeof(uint64_t));
        cache_file.write(reinterpret_cast<const char*>(values.data()), values.size());
        cache_file.close();
    }

    // Instant O(log N) lookup in decoded cache
    static size_t find_transition_index(const std::vector<uint64_t>& timestamps, uint64_t target_time) {
        auto it = std::upper_bound(timestamps.begin(), timestamps.end(), target_time);
        if (it == timestamps.begin()) return 0;
        return std::distance(timestamps.begin(), it) - 1;
    }
};
