"""HEKA interleaved trace storage.

PatchMaster stores long multi-channel continuous sweeps in alternating
blocks (TrInterleaveSize bytes of one trace every TrInterleaveSkip
bytes). Reading a trace as one contiguous run splices the other channel
in at every block. This builds a two-channel interleaved buffer and
checks each trace comes back whole.

    python tests/heka_interleave_check.py     # expects "OK"
"""

from __future__ import annotations

import os
import sys

import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', 'backend'))

from readers.heka_native.pul import PulTrace, read_trace_data  # noqa: E402


def _trace(offset: int, n: int, il_size: int, il_skip: int) -> PulTrace:
    return PulTrace(
        label='t', data_offset=offset, n_points=n, data_format=0,
        data_scaler=1.0, zero_data=0.0, x_interval=1e-4, x_start=0.0,
        y_unit='V', x_unit='s', recording_mode=4, holding=0.0,
        interleave_size=il_size, interleave_skip=il_skip,
    )


def main() -> None:
    header = 256
    block = 1000                      # samples per block
    n = 3 * block + 417               # last block is partial
    a = np.arange(n, dtype='<i2')            # channel 1: 0, 1, 2, …
    b = -np.arange(n, dtype='<i2') - 1       # channel 2: -1, -2, …

    buf = bytearray(header)
    # PatchMaster allocates whole blocks: the partial last block of each
    # trace is padded, so every block sits on the il_skip grid.
    for start in range(0, n, block):
        for ch in (a, b):
            chunk = ch[start:start + block].tobytes()
            buf += chunk + bytes(block * 2 - len(chunk))
    data = bytes(buf)

    il = block * 2                    # bytes
    got_a = read_trace_data(data, 0, _trace(header, n, il, 2 * il))
    got_b = read_trace_data(data, 0, _trace(header + il, n, il, 2 * il))
    assert np.array_equal(got_a, a.astype(np.float64)), 'channel 1 not de-interleaved'
    assert np.array_equal(got_b, b.astype(np.float64)), 'channel 2 not de-interleaved'

    # A sweep that fits in one block is stored contiguously even when the
    # interleave fields are set (and the second trace has them at 0).
    m = 300
    short = bytes(header) + a[:m].tobytes() + b[:m].tobytes()
    got = read_trace_data(short, 0, _trace(header, m, il, 2 * il))
    assert np.array_equal(got, a[:m].astype(np.float64)), 'short interleaved-flagged trace'
    got = read_trace_data(short, 0, _trace(header + 2 * m, m, 0, 0))
    assert np.array_equal(got, b[:m].astype(np.float64)), 'contiguous trace'

    # Truncated file: zeros of the right length, no exception.
    got = read_trace_data(data[:-(block * 2 - 417 * 2) - 10], 0, _trace(header + il, n, il, 2 * il))
    assert got.shape == (n,) and not got.any(), 'truncated interleaved trace'

    print('OK')


if __name__ == '__main__':
    main()
