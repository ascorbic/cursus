"""Where data lives, taken from the environment."""

import os
from collections.abc import Mapping
from pathlib import Path

import httpx

from cursus_pipeline.errors import CursusError
from cursus_pipeline.r2 import Credentials, account_endpoint, credentials_from_token
from cursus_pipeline.store import LayeredStore, LocalStore, S3Store

PIPELINE_ROOT = Path(__file__).resolve().parents[2]
REPOSITORY_ROOT = PIPELINE_ROOT.parent

DATA_DIR_VARIABLE = "CURSUS_DATA_DIR"
BUCKET_VARIABLE = "CURSUS_R2_BUCKET"
ENDPOINT_VARIABLE = "CURSUS_R2_ENDPOINT"
KEY_ID_VARIABLE = "CURSUS_R2_ACCESS_KEY_ID"
SECRET_VARIABLE = "CURSUS_R2_SECRET_ACCESS_KEY"
TOKEN_VARIABLE = "CLOUDFLARE_API_TOKEN"
ACCOUNT_VARIABLE = "CLOUDFLARE_ACCOUNT_ID"


def data_directory(environment: Mapping[str, str] = os.environ) -> Path:
    if configured := environment.get(DATA_DIR_VARIABLE):
        return Path(configured).expanduser().resolve()
    if not (REPOSITORY_ROOT / "pnpm-workspace.yaml").is_file():
        raise CursusError(f"not running from a Cursus checkout: set {DATA_DIR_VARIABLE}")
    return REPOSITORY_ROOT / "data"


def remote_store(
    environment: Mapping[str, str] = os.environ, transport: httpx.BaseTransport | None = None
) -> S3Store | None:
    """The configured remote, or None.

    Naming a bucket is what turns the remote on. A Cloudflare API token alone does not, because it
    may be in the environment for other tools. Anything else half-configured is an error.
    """

    def get(variable: str) -> str:
        return environment.get(variable, "").strip()

    bucket, endpoint, account_id = (
        get(BUCKET_VARIABLE),
        get(ENDPOINT_VARIABLE),
        get(ACCOUNT_VARIABLE),
    )
    key_id, secret, token = get(KEY_ID_VARIABLE), get(SECRET_VARIABLE), get(TOKEN_VARIABLE)
    if not bucket:
        if endpoint or key_id or secret:
            raise CursusError(f"the remote store is only partly configured: set {BUCKET_VARIABLE}")
        return None

    if not endpoint:
        if not account_id:
            raise CursusError(f"the remote store needs {ENDPOINT_VARIABLE} or {ACCOUNT_VARIABLE}")
        endpoint = account_endpoint(account_id)
    if key_id or secret:
        if not (key_id and secret):
            raise CursusError(f"set both {KEY_ID_VARIABLE} and {SECRET_VARIABLE}, or neither")
        credentials = Credentials(key_id, secret)
    elif token:
        if not account_id:
            raise CursusError(f"using {TOKEN_VARIABLE} also needs {ACCOUNT_VARIABLE}")
        credentials = credentials_from_token(token, account_id, transport)
    else:
        raise CursusError(
            f"the remote store has no credentials: set {KEY_ID_VARIABLE} and {SECRET_VARIABLE}, "
            f"or {TOKEN_VARIABLE} and {ACCOUNT_VARIABLE}"
        )
    return S3Store.connect(
        endpoint=endpoint,
        bucket=bucket,
        access_key_id=credentials.access_key_id,
        secret_access_key=credentials.secret_access_key,
    )


def open_store(data_dir: Path | None = None) -> LayeredStore:
    return LayeredStore(LocalStore(data_dir or data_directory()), remote_store())
