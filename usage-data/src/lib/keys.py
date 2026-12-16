"""HMAC-SHA256 of learner keys inside DuckDB, which has no hmac function.

The job passes the inner and outer pads, as hex, in the environment of the
duckdb child, never the key itself. The pads are as good as the key (XOR
recovers it), so only DuckDB children that hash get them, and the macro is
TEMP so neither is stored in the output file.
"""

import hashlib

UUID_RE = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"

HMAC_MACRO = (
    "CREATE OR REPLACE TEMP MACRO hmac(m) AS CASE WHEN m IS NULL THEN NULL "
    "ELSE sha256(unhex(getenv('HMAC_OPAD')) || unhex(sha256(unhex(getenv('HMAC_IPAD')) || encode(m)))) END;"
)


def hmac_pads(key):
    """(ipad_hex, opad_hex) for HMAC-SHA256 with this key, as RFC 2104 builds them."""
    k = key.encode() if isinstance(key, str) else key
    if len(k) > 64:
        k = hashlib.sha256(k).digest()
    k = k.ljust(64, b"\0")
    return bytes(b ^ 0x36 for b in k).hex(), bytes(b ^ 0x5C for b in k).hex()


def pad_env(key):
    ipad, opad = hmac_pads(key)
    return {"HMAC_IPAD": ipad, "HMAC_OPAD": opad}
