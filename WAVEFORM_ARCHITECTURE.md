# PAWF: Pasupathi Waveform Format Specification (`.pawf`)
## Columnar Stream Architecture, Decoders (C++ & JavaScript), and Memory-Mapped Cache

---

## 1. Executive Summary & Design Vision

**PAWF (`.pawf`)** uses a **Columnar / Signal-Wise Continuous Storage Model** with a dual-layer extraction architecture:
1. **Primary Format (`.pawf`)**: Compact, compressed archive format with a human-readable JSON Directory Header and independent binary signal stream blocks.
2. **Extraction Engine (C++ & JavaScript / WebAssembly)**: High-speed decoders for backend simulators, native viewers (GTKWave/Surfer), and modern web-based waveform UIs.
3. **Decoded Signal Cache / Temp File (`.pawfc` / memory-mapped cache)**: Instantaneous, zero-copy random access for interactive waveform scrolling, zooming, and bus expansion.

![PAWF Architecture and Subsystems Diagram](./images/pawf_pawf_architecture_and_subsystems_diagram.png)
*Figure 1-1: PAWF End-to-End Architecture, Decoder Ecosystem, and Decoded Cache Layer.*

---

## 2. File Layout & Section Map

A `.pawf` file consists of four primary sections:

```text
+-------------------------------------------------------------------+
| 1. MAGIC HEADER (16 bytes)                                        |
|    - Magic Bytes: "PAWF\x01\x00\x00\x00" (8 bytes)                |
|    - JSON Directory Length: uint64_t (8 bytes)                    |
+-------------------------------------------------------------------+
| 2. JSON METADATA & STREAM DIRECTORY                               |
|    - Scope hierarchy, signal names, bit widths                    |
|    - Exact byte offset & length of each signal's stream block     |
+-------------------------------------------------------------------+
| 3. INDEPENDENT SIGNAL STREAM BLOCKS                               |
|    - Signal 0: [Delta-T, Val] [Delta-T, Val] ...                  |
|    - Signal 1: [Delta-T, Val] [Delta-T, Val] ...                  |
|    - Signal N: [Delta-T, Val] [Delta-T, Val] ...                  |
+-------------------------------------------------------------------+
| 4. FOOTER (16 bytes)                                              |
|    - JSON Directory Offset: uint64_t (8 bytes)                    |
|    - EOF Magic Marker: "PAWF_EOF" (8 bytes)                       |
+-------------------------------------------------------------------+
```

---

## 3. JSON Metadata & Stream Directory Schema

The JSON header provides metadata and $O(1)$ random seek offsets:

```json
{
  "pawf_version": "1.0",
  "timescale": "1ns",
  "top_module": "test_top",
  "date": "2026-11-16T22:20:00Z",
  "signals": [
    {
      "id": 0,
      "name": "clk",
      "path": "test_top.clk",
      "width": 1,
      "stream_offset": 1024,
      "stream_bytes": 4820,
      "transition_count": 2410
    },
    {
      "id": 1,
      "name": "reset_n",
      "path": "test_top.reset_n",
      "width": 1,
      "stream_offset": 5844,
      "stream_bytes": 16,
      "transition_count": 2
    },
    {
      "id": 2,
      "name": "data",
      "path": "test_top.data",
      "width": 8,
      "stream_offset": 5860,
      "stream_bytes": 89400,
      "transition_count": 9930
    }
  ]
}
```

---

## 4. Signal Binary Stream Syntax & Timestamp Encoding

### 4.1 Value Bit-Packing Standard (IEEE 1364 4-State)
Each bit of a signal occupies **2 binary bits**:

| State | Verilog Meaning | 2-Bit Binary Code |
| :---: | :---: | :---: |
| **`0`** | Logic Low | `00` |
| **`1`** | Logic High | `01` |
| **`x`** | Unknown / Floating | `10` |
| **`z`** | High-Impedance | `11` |

$$\text{Value Bytes} = \left\lceil \frac{2 \times \text{width}}{8} \right\rceil$$

### 4.2 Stream Event Sequence:
Each event within a signal block consists of:
```text
[Delta-T : LEB128 Varint] [Packed Value : Fixed Bytes]
```

- **Delta-T ($\Delta T$)**: $T_{\text{current}} - T_{\text{previous}}$. Encoded using **LEB128 Varint** where small deltas ($< 128$) take only **1 byte**.

---

## 5. Fast Extraction & Decoded Cache Layer (`.pawfc` Temp File)

When an interactive waveform viewer renders a signal, repeatedly decoding Varints on every zoom/scroll event creates unnecessary CPU overhead.

### The Fast Decoded Cache Structure:
Upon first access to signal $i$, the engine extracts its compressed binary stream into a **flat, uncompressed, memory-mapped cache file (`.pawfc`)** or in-memory arrays:

```text
Decoded Temp Cache Layout for Signal i:
+-------------------------------------------------------------------+
| Header: { uint32_t signal_id, uint64_t total_transitions }        |
+-------------------------------------------------------------------+
| Parallel Array 1: Timestamps (uint64_t[total_transitions])        |
|   T[0], T[1], T[2], ..., T[N-1] (Strictly monotonically sorted)   |
+-------------------------------------------------------------------+
| Parallel Array 2: Values (uint8_t[total_transitions * val_bytes]) |
|   V[0], V[1], V[2], ..., V[N-1]                                   |
+-------------------------------------------------------------------+
```

### Why the Cache Layer Enables Real-Time Rendering:
1. **$O(\log N)$ Binary Search**: Because `Timestamps[]` is a flat, strictly sorted 64-bit array, finding the signal value at timestamp $T = 452,180$ is a single standard `std::lower_bound` or binary search.
2. **Direct GPU / WebGL Upload**: The flat arrays can be fed directly into a WebGL or HTML5 Canvas vertex buffer for rendering 60 FPS waveform plots.
3. **Zero Decode Overhead on Rerender**: Panning and zooming require zero decoding work.

---

## 6. Complete C++ Decoder Implementation (`pawf_reader.h` / `.cpp`)

```cpp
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
    // Decodes a single signal's compressed stream into flat arrays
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

    // Creates / saves a flat decoded temp file for instant random access
    static void save_temp_cache(const std::string& temp_filename,
                                const std::vector<uint64_t>& timestamps,
                                const std::vector<uint8_t>& values,
                                int val_bytes) {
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
```

---

## 7. Complete JavaScript Decoder Implementation (`pawf_reader.js`)

Designed for modern browser environments, Web Workers, Electron, and VS Code extensions using typed arrays:

```javascript
/**
 * PAWF Signal Stream Decoder for JavaScript / TypeScript
 */
class PawfSignalDecoder {
    /**
     * Decodes a signal's compressed binary stream into high-performance TypedArrays
     * @param {Uint8Array} streamBytes - Binary slice of the signal stream
     * @param {number} bitWidth - Bit width of the signal (from JSON metadata)
     * @returns {{ timestamps: BigUint64Array, values: Uint8Array, count: number }}
     */
    static decodeStream(streamBytes, bitWidth) {
        const valBytesPerTransition = Math.ceil((2 * bitWidth) / 8);
        const dataLength = streamBytes.length;
        let ptr = 0;

        // Dynamic buffers for fast decoding
        const timestampsList = [];
        const valuesList = [];

        let currentTime = 0n;

        while (ptr < dataLength) {
            // 1. Decode LEB128 Varint Delta-T
            let deltaT = 0n;
            let shift = 0n;
            while (true) {
                const byte = streamBytes[ptr++];
                deltaT |= BigInt(byte & 0x7F) << shift;
                if ((byte & 0x80) === 0) break;
                shift += 7n;
            }

            // 2. Accumulate absolute timestamp
            currentTime += deltaT;
            timestampsList.push(currentTime);

            // 3. Extract packed value bytes
            for (let b = 0; b < valBytesPerTransition; b++) {
                valuesList.push(streamBytes[ptr++]);
            }
        }

        const transitionCount = timestampsList.length;

        // Convert to zero-copy TypedArrays for instant rendering & WebGL transfer
        const timestamps = new BigUint64Array(timestampsList);
        const values = new Uint8Array(valuesList);

        return { timestamps, values, count: transitionCount, valBytes: valBytesPerTransition };
    }

    /**
     * Converts a 2-bit packed byte into standard Verilog string ('0', '1', 'x', 'z')
     * @param {number} twoBitVal
     * @returns {string}
     */
    static stateToString(twoBitVal) {
        switch (twoBitVal & 0x03) {
            case 0: return '0';
            case 1: return '1';
            case 2: return 'x';
            case 3: return 'z';
            default: return 'x';
        }
    }

    /**
     * Binary search for O(log N) instantaneous time query
     * @param {BigUint64Array} timestamps
     * @param {bigint} targetTime
     * @returns {number} Index of active transition
     */
    static findTransitionIndex(timestamps, targetTime) {
        let low = 0;
        let high = timestamps.length - 1;
        let bestIndex = 0;

        while (low <= high) {
            const mid = (low + high) >> 1;
            if (timestamps[mid] <= targetTime) {
                bestIndex = mid;
                low = mid + 1;
            } else {
                high = mid - 1;
            }
        }
        return bestIndex;
    }
}

// Module export for Node.js, Webpack, and Browsers
if (typeof module !== 'undefined' && module.exports) {
    module.exports = { PawfSignalDecoder };
}
```

---

## 8. Summary of Extraction Workflow

![PAWF Extraction and Rendering Sequence](./images/pawf_pawf_extraction_and_rendering_sequence.png)
*Figure 8-1: PAWF Signal Extraction and 60 FPS Interactive Waveform Rendering Workflow.*

---

## 9. Architectural Tradeoffs, Design Decisions & Mitigations

While PAWF's pure columnar architecture provides near-instantaneous $O(1)$ random seek times and 60 FPS viewer responsiveness, it presents specific operational tradeoffs. The following standardized design decisions and mitigations govern the PAWF specification:

### 9.1 Simulator Spool-and-Merge Architecture
* **Challenge**: Simulation progresses in chronological lockstep across time ($T_0 \to T_1 \to \dots$). Buffering continuous columnar streams for thousands of signals in RAM causes excessive memory pressure.
* **Architectural Decision**: 
  - The simulator runtime allocates lightweight stream write buffers per active signal backed by individual temporary spool files (e.g., `<dump_prefix>.tmp/sig_<id>.bin`).
  - Upon simulation termination (`$finish`), the merger process writes the final JSON Directory Header, concatenates the binary spool streams into the `.pawf` file using zero-copy file transfer mechanisms, and removes the temporary directory.
  - **Result**: Predictable, minimal RAM consumption throughout the simulation run.

### 9.2 Real-Time Live Streaming Variant (`.pawfs`)
* **Challenge**: Interactive in-flight inspection (e.g., viewing waveforms while a long-running batch simulation is still actively computing) requires immediate time-ordered disk flushes.
* **Architectural Decision**:
  - A sister format, **PAWFS (`.pawfs` - Pasupathi Streamed)**, is defined for live-streaming workflows. PAWFS flushes time-sliced chronological blocks with a forward-streaming index.
  - While `.pawfs` files carry larger storage overhead during runtime, a native conversion utility (`pawfs2pawf`) consolidates settled `.pawfs` streams into standard columnar `.pawf` files upon simulation completion.
  - See `PAWFS_STREAM_ARCHITECTURE.md` for full formal specifications of the streaming variant.

### 9.3 Inter-Signal Delta-T Decoupling
* **Tradeoff Analysis**: Redundantly encoding delta timestamps ($\Delta T$) on each signal stream trades a minor storage overhead for total stream autonomy.
* **Architectural Decision**: Retain independent LEB128 Varint timestamps per signal. This guarantees that any signal can be extracted, decoded, and rendered independently without requiring inter-signal cross-referencing or de-interleaving passes.

### 9.4 Hierarchical Path Compression via LZ String Tables
* **Challenge**: In multi-million gate ASIC netlists, repeated full hierarchical scope strings (e.g., `top.soc.cpu_cluster.core_0.alu...`) would bloat the JSON Directory Header into gigabytes.
* **Architectural Decision**:
  - The JSON Directory Header supports an indexed **Scope Table** (`scopes: string[]`).
  - Signals reference hierarchical paths via array indices (`scope_id: int`) rather than repeating verbose path strings.
  - Optional dictionary compression (LZ4 / Zstandard stream wrapper) is supported for the JSON header block without altering the raw binary layout of signal blocks.

### 9.5 Open-Source Toolchain Integration & Plugin Ecosystem
* **Architectural Decision**: Ensure universal adoption across the EDA ecosystem by providing first-class integration tools:
  - **Bidirectional Translators**: High-throughput CLI converters `pawf2vcd` and `vcd2pawf`.
  - **Native C++ Plugins**: Reader integration shared library for **GTKWave**.
  - **WebAssembly / TypeScript Package**: Zero-copy reader modules for web-native viewers (such as **Surfer**) and modern IDE extensions.
