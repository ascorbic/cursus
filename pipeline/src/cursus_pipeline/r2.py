"""Derive S3 credentials for Cloudflare R2 from a Cloudflare API token.

Cloudflare documents the derivation at https://developers.cloudflare.com/r2/api/tokens/: the access
key id is the token's id, and the secret access key is the SHA-256 hex digest of its value.
"""

import hashlib
import re
from dataclasses import dataclass, field

import httpx

from cursus_pipeline.errors import CursusError

API = "https://api.cloudflare.com/client/v4"


@dataclass(frozen=True)
class Credentials:
    access_key_id: str
    secret_access_key: str = field(repr=False)


def account_endpoint(account_id: str) -> str:
    if not re.fullmatch(r"[0-9a-f]{32}", account_id):
        raise CursusError("CLOUDFLARE_ACCOUNT_ID is not a 32-character hexadecimal account id")
    return f"https://{account_id}.r2.cloudflarestorage.com"


def credentials_from_token(
    token: str, account_id: str, transport: httpx.BaseTransport | None = None
) -> Credentials:
    # An invalid header value would be quoted, token included, in the HTTP library's error.
    if not re.fullmatch(r"[\x21-\x7e]+", token):
        raise CursusError("CLOUDFLARE_API_TOKEN contains characters that no token has")
    return Credentials(
        access_key_id=_token_id(token, account_id, transport),
        secret_access_key=hashlib.sha256(token.encode()).hexdigest(),
    )


def _token_id(token: str, account_id: str, transport: httpx.BaseTransport | None) -> str:
    """Ask Cloudflare for the token's id.

    Tokens belong to an account or to a user, each has its own endpoint, and the token does not say
    which kind it is.
    """
    headers = {"Authorization": f"Bearer {token}", "User-Agent": "cursus-pipeline"}
    refusals = []
    with httpx.Client(transport=transport, headers=headers, timeout=30.0) as client:
        for owner in (f"accounts/{account_id}", "user"):
            kind = owner.split("/")[0]
            try:
                response = client.get(f"{API}/{owner}/tokens/verify")
            except httpx.TransportError as error:
                raise CursusError(
                    f"could not reach Cloudflare to look up the API token ({type(error).__name__})"
                ) from error
            if response.status_code != 200:
                refusals.append(f"{kind}: HTTP {response.status_code}")
                continue
            try:
                result = response.json()["result"]
                token_id, status = result["id"], result["status"]
            except (ValueError, KeyError, TypeError) as error:
                raise CursusError("Cloudflare's token check gave an unexpected response") from error
            if status != "active":
                raise CursusError(f"the Cloudflare API token is {status}, not active")
            return str(token_id)
    raise CursusError(f"Cloudflare did not accept the API token ({', '.join(refusals)})")
