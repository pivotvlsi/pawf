/**
 * PAWF Signal Stream Decoder for JavaScript / TypeScript
 * Part of the open-source Pasupathi Waveform Format (PAWF) ecosystem.
 */
class PawfSignalDecoder {
    /**
     * Decodes a signal's compressed binary stream into high-performance TypedArrays
     * @param {Uint8Array} streamBytes - Binary slice of the signal stream
     * @param {number} bitWidth - Bit width of the signal (from JSON metadata)
     * @returns {{ timestamps: BigUint64Array, values: Uint8Array, count: number, valBytes: number }}
     */
    static decodeStream(streamBytes, bitWidth) {
        const valBytesPerTransition = Math.ceil((2 * bitWidth) / 8);
        const dataLength = streamBytes.length;
        let ptr = 0;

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

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { PawfSignalDecoder };
}
