# PAWF: Pasupathi Waveform Format Specification

Open-Source Hardware Simulation Waveform Standard by **PivotVLSI**.

---

## Overview

Traditional digital simulation waveform formats (such as standard VCD) suffer from severe limitations in modern EDA toolchains:
- **Sequential Row Layout**: VCD interleaves all signal changes chronologically, forcing viewers to parse entire multi-gigabyte files into memory before any single signal can be rendered.
- **Slow Viewer Startup**: Opening a 10 GB VCD file can take minutes, freezing waveform viewers and web browsers.

**PAWF (`.pawf`)** and its streaming counterpart **PAWFS (`.pawfs`)** solve this through a **Columnar / Signal-Wise Continuous Storage Model**:
1. **$O(1)$ Random Seeking**: The JSON Directory Header provides direct byte offsets and transition counts for every signal. Loading 10 signals from a 100,000-signal dump takes milliseconds.
2. **Ultra-Compact Binary Encoding**: LEB128 Varint timestamp deltas combined with packed 2-bit IEEE 1364 4-state logic (`0, 1, x, z`).
3. **Decoded Signal Cache (`.pawfc`)**: Converts compressed streams into flat, strictly monotonic parallel arrays (`uint64_t[]` timestamps, `uint8_t[]` values) for instant $O(\log N)$ binary searching and 60 FPS WebGL / Canvas rendering.
4. **Live In-Flight Streaming (`.pawfs`)**: Checkpointed multi-file intermediate stream bundle that enables live waveform visualization while the simulator is still executing.

---

## Directory Structure

```text
pawf_spec/
├── README.md                           # Overview and quick-start guide
├── WAVEFORM_ARCHITECTURE.md            # Complete PAWF (.pawf) specification
├── PAWFS_STREAM_ARCHITECTURE.md        # Complete PAWFS (.pawfs) live stream specification
├── images/                             # Publication-quality IEEE architecture diagrams
│   ├── pawf_pawf_architecture_and_subsystems_diagram.png
│   ├── pawf_pawf_extraction_and_rendering_sequence.png
│   ├── pawfs_pawfs_architecture_and_subsystems_diagram.png
│   └── pawfs_pawfs_stream_sequence_diagram.png
├── cpp/                                # Reference C++ Implementation
│   ├── pawf_reader.h                   # C++ high-speed decoder & cache builder
│   └── pawfs_spooler.h                 # C++ intermediate multi-file spooler
└── js/                                 # Reference JavaScript Implementation
    └── pawf_reader.js                  # Zero-copy TypedArray decoder for browsers & Node.js
```

---

## Specifications

- **[WAVEFORM_ARCHITECTURE.md](./WAVEFORM_ARCHITECTURE.md)**: Full specification for the archived `.pawf` file format.
- **[PAWFS_STREAM_ARCHITECTURE.md](./PAWFS_STREAM_ARCHITECTURE.md)**: Full specification for the live-streaming intermediate `.pawfs` bundle.

---

## License

This specification and reference implementations are released under the Apache-2.0 / MIT Open-Source License by PivotVLSI.
