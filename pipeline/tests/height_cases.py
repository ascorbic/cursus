"""Height tiles at the limits of the format, which the client's tests read as well."""

import numpy as np

from cursus_pipeline.heights import APRON, NO_DATA, SIDE, Samples


def cases() -> dict[str, Samples]:
    rows, columns = np.mgrid[0:SIDE, 0:SIDE]
    ramp = rows * 200 + columns * 3 + rows * columns % 7

    hole = ramp.copy()
    hole[np.hypot(rows - 90, columns - 140) < 40] = NO_DATA
    # The north-east corner too, as at the edge of the area.
    hole[200:, 180:] = NO_DATA

    apron = np.full((SIDE, SIDE), 20000)
    apron[0], apron[-1], apron[:, 0], apron[:, -1] = 1, 65534, NO_DATA, 300
    assert (apron[APRON:-APRON, APRON:-APRON] == 20000).all()

    found = {
        "ramp": ramp,
        "empty": np.full((SIDE, SIDE), NO_DATA),
        "hole": hole,
        "low": (rows + 2 * columns) % 5,
        "high": 65534 - (rows + 2 * columns) % 5,
        # Differences as large as they can be, in both directions.
        "extremes": np.choose((rows // 3 + columns // 5) % 3, [0, 65534, NO_DATA]),
        "apron": apron,
    }
    return {name: samples.astype(np.uint16) for name, samples in found.items()}
