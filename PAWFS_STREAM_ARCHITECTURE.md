# PAWFS: Pasupathi Streamed Waveform Format Specification (`.pawfs`)
## Intermediate Checkpointed Stream Bundle Architecture for Live Waveform Viewing and Rapid Merging

---

## 1. Executive Summary & Design Vision

**PAWFS (`.pawfs`)** is the intermediate, live-streaming representation of **PAWF (`.pawf`)**. 

Instead of buffering continuous columnar data in simulator memory or introducing a completely disparate time-slice packet format, **PAWFS is an intermediate PAWF bundle**:
1. **Independent Per-Signal Continuous Spool Files**: During simulation, every dumped signal streams its transitions directly into its own dedicated binary file (`sig_<id>.bin`). There is zero file contention and zero inter-signal lock overhead.
2. **Periodic Checkpointed Directory (`manifest.json`)**: At regular simulation intervals (e.g. every 10 µs or 100 µs), the simulator synchronizes an atomic JSON directory recording **what simulation time and byte counts have been reached up to then**.
3. **Live Waveform Viewing with Zero Wait**: Any standard PAWF viewer (C++ or JavaScript) can open the bundle mid-simulation, read `manifest.json`, and decode `sig_<id>.bin` up to the recorded byte length.
4. **Instant Post-Sim Consolidation at `$finish`**: When simulation completes, a fast zero-copy concatenation merges the intermediate bundle into a single-file `.pawf` archive, deleting the spool directory.

![PAWFS Architecture and Subsystems Diagram](./images/pawfs_pawfs_architecture_and_subsystems_diagram.png)
*Figure 1-1: PAWFS Live Intermediate Streaming Bundle Architecture, Directory Checkpointing, and Single-File Merge.*

---

## 2. Bundle Structure & Layout

A `.pawfs` intermediate instance is structured as a dedicated directory bundle (`<dump_prefix>.pawfs/`):

```text
<dump_prefix>.pawfs/
├── manifest.json       # Atomic checkpointed directory (updated periodically)
├── sig_0.bin           # Continuous binary stream for Signal 0 (e.g., clk)
├── sig_1.bin           # Continuous binary stream for Signal 1 (e.g., reset_n)
├── sig_2.bin           # Continuous binary stream for Signal 2 (e.g., addr[31:0])
└── sig_N.bin           # Continuous binary stream for Signal N (e.g., wdata[31:0])
```

### 2.1 Why Separate Signal Files Eliminate Streaming Bottlenecks:
- **No Shared File Locks**: The simulator appends to individual file descriptors without needing to interleave or serialize writes across threads.
- **Identical Binary Syntax**: Each `sig_<id>.bin` contains the exact same `[Delta-T : LEB128 Varint] [Packed 2-Bit Value]` transition stream as the final `.pawf` archive.
- **Trivial Concatenation**: Merging at `$finish` does not require re-encoding any data—it is a pure sequential file append.

---

## 3. Checkpointed Directory Schema (`manifest.json`)

Whenever the simulator reaches a sync barrier, it updates `manifest.json` with the current simulation timestamp, byte length, and transition count reached **up to then**:

```json
{
  "pawfs_version": "1.0",
  "timescale": "1ns",
  "top_module": "test_top",
  "sim_time_current": 450000,
  "checkpoint_sequence": 45,
  "is_simulation_active": true,
  "signals": [
    {
      "id": 0,
      "name": "clk",
      "path": "test_top.clk",
      "width": 1,
      "file": "sig_0.bin",
      "stream_bytes": 12400,
      "transition_count": 6200
    },
    {
      "id": 1,
      "name": "reset_n",
      "path": "test_top.reset_n",
      "width": 1,
      "file": "sig_1.bin",
      "stream_bytes": 16,
      "transition_count": 2
    },
    {
      "id": 2,
      "name": "data",
      "path": "test_top.data",
      "width": 32,
      "file": "sig_2.bin",
      "stream_bytes": 89400,
      "transition_count": 9930
    }
  ]
}
```

### Key Properties:
- `sim_time_current`: Highest simulation timestamp settled and flushed.
- `stream_bytes`: The safe byte limit the viewer may read from `sig_<id>.bin`. Reading only up to this offset prevents reading partial, unflushed Varint bytes.
- `is_simulation_active`: Flag indicating whether the simulator is actively appending or has exited.

---

## 4. Live Waveform Viewing Engine

Because each `sig_<id>.bin` uses standard PAWF encoding, **viewers do not need a separate decoding engine**.

```text
[Waveform Viewer UI]
       |
       v
1. Read manifest.json (Poll every 100ms or on inotify / FileSystemWatcher)
       |
       +--> Obtain sim_time_current and stream_bytes for visible signals
       |
2. Read sig_i.bin from byte offset 0 up to stream_bytes
       |
3. Decode via standard PawfSignalDecoder::decode_stream()
       |
4. Update display traces & advance time ruler to sim_time_current
```

### Incremental Stream Appending:
If the viewer has already decoded up to byte $B_{\text{prev}}$, it does not re-parse the file from the beginning. It simply seeks to $B_{\text{prev}}$, reads the delta slice $(B_{\text{current}} - B_{\text{prev}})$, and appends the decoded transitions directly into its `Timestamps[]` and `Values[]` typed arrays.

---

## 5. Post-Simulation Consolidation (`pawfs2pawf` / `$finish` Teardown)

When the simulation completes (`$finish`):
1. **Flush Final Manifest**: The simulator writes `is_simulation_active: false` and the final `sim_time_current`.
2. **Compute Merged Byte Offsets**:
   - Offset 0: `PAWF\x01\x00\x00\x00` Magic Header (16 bytes).
   - Offset 16: Merged JSON Directory Header (with absolute `stream_offset` replacing individual filenames).
   - Stream data offsets: Positioned sequentially immediately following the JSON directory.
3. **Zero-Copy File Concatenation**:
   - On Windows: `CopyFileEx` / Win32 file streaming.
   - On Linux: `sendfile()` system call for kernel-level zero-copy concatenation.
4. **Cleanup**:
   - The intermediate `.pawfs` directory and `sig_*.bin` spool files are unlinked, leaving behind only the single `.pawf` file.

---

## 6. Reference C++ Implementation for Intermediate Spooling (`pawfs_spooler.h`)

```cpp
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
        // Flush all active file descriptors
        for (auto& sig : signals) {
            sig.stream_file.flush();
        }

        // Write atomic manifest.json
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
```

---

## 7. Summary of Intermediate Spooling & Live View Workflow

![PAWFS Stream Sequence Diagram](./images/pawfs_pawfs_stream_sequence_diagram.png)
*Figure 7-1: PAWFS Live Intermediate Spooling, Checkpointed Directory Synchronization, and Incremental Viewer Workflow.*
