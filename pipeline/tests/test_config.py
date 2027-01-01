import hashlib
from pathlib import Path
from typing import Any

import httpx
import pytest

from cursus_pipeline import cli
from cursus_pipeline.config import remote_store
from cursus_pipeline.errors import CursusError
from cursus_pipeline.r2 import credentials_from_token
from cursus_pipeline.store import S3Store

ACCOUNT = "0123456789abcdef" * 2
TOKEN = "made-up-token"
TOKEN_ID = "made-up-token-id"
TOKEN_ENVIRONMENT = {
    "CURSUS_R2_BUCKET": "bucket",
    "CLOUDFLARE_API_TOKEN": TOKEN,
    "CLOUDFLARE_ACCOUNT_ID": ACCOUNT,
}
KEY_ENVIRONMENT = {
    "CURSUS_R2_ACCESS_KEY_ID": "explicit-id",
    "CURSUS_R2_SECRET_ACCESS_KEY": "explicit-secret",
}


class FakeCloudflare:
    def __init__(self, owner: str, status: str = "active") -> None:
        self.owner = owner
        self.status = status
        self.paths: list[str] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        assert request.headers["authorization"] == f"Bearer {TOKEN}"
        self.paths.append(request.url.path)
        if f"/{self.owner}/" not in request.url.path:
            return httpx.Response(401, json={"success": False, "result": None})
        result = {"id": TOKEN_ID, "status": self.status}
        return httpx.Response(200, json={"success": True, "result": result})


def signing(store: S3Store | None) -> tuple[str, str, str]:
    assert store is not None
    client: Any = store._client
    credentials = client._request_signer._credentials
    return client.meta.endpoint_url, credentials.access_key, credentials.secret_key


@pytest.mark.parametrize("owner", ["accounts", "user"])
def test_credentials_from_an_api_token(owner: str) -> None:
    cloudflare = FakeCloudflare(owner)
    store = remote_store(TOKEN_ENVIRONMENT, httpx.MockTransport(cloudflare))
    assert signing(store) == (
        f"https://{ACCOUNT}.r2.cloudflarestorage.com",
        TOKEN_ID,
        hashlib.sha256(TOKEN.encode()).hexdigest(),
    )
    expected = [f"/client/v4/accounts/{ACCOUNT}/tokens/verify", "/client/v4/user/tokens/verify"]
    assert cloudflare.paths == expected[: 1 if owner == "accounts" else 2]


def test_explicit_keys_win_over_a_token() -> None:
    cloudflare = FakeCloudflare("accounts")
    environment = {
        **TOKEN_ENVIRONMENT,
        **KEY_ENVIRONMENT,
        "CURSUS_R2_ENDPOINT": "https://s3.example.test",
    }
    store = remote_store(environment, httpx.MockTransport(cloudflare))
    assert signing(store) == ("https://s3.example.test", "explicit-id", "explicit-secret")
    assert cloudflare.paths == []


@pytest.mark.parametrize(
    "cloudflare", [FakeCloudflare("nobody"), FakeCloudflare("user", "expired")]
)
def test_rejected_token_is_an_error_that_does_not_show_it(cloudflare: FakeCloudflare) -> None:
    with pytest.raises(CursusError) as caught:
        remote_store(TOKEN_ENVIRONMENT, httpx.MockTransport(cloudflare))
    assert TOKEN not in str(caught.value)


def test_malformed_token_is_not_shown() -> None:
    with pytest.raises(CursusError) as caught:
        credentials_from_token("line-one\nline-two", ACCOUNT)
    assert "line" not in str(caught.value)


def test_secrets_are_not_in_the_representation() -> None:
    credentials = credentials_from_token(
        TOKEN, ACCOUNT, httpx.MockTransport(FakeCloudflare("user"))
    )
    assert credentials.secret_access_key not in repr(credentials)


def test_no_bucket_means_no_remote() -> None:
    assert remote_store({}) is None
    token_only = {key: TOKEN_ENVIRONMENT[key] for key in TOKEN_ENVIRONMENT if "BUCKET" not in key}
    assert remote_store(token_only) is None


@pytest.mark.parametrize(
    ("environment", "message"),
    [
        (KEY_ENVIRONMENT, "CURSUS_R2_BUCKET"),
        ({"CURSUS_R2_BUCKET": "b"}, "CURSUS_R2_ENDPOINT or CLOUDFLARE_ACCOUNT_ID"),
        ({"CURSUS_R2_BUCKET": "b", "CLOUDFLARE_ACCOUNT_ID": ACCOUNT}, "no credentials"),
        ({"CURSUS_R2_BUCKET": "b", "CLOUDFLARE_ACCOUNT_ID": "x.evil"}, "not a 32-character"),
        (
            {**TOKEN_ENVIRONMENT, "CURSUS_R2_ACCESS_KEY_ID": "only-half"},
            "set both",
        ),
    ],
)
def test_partial_configuration_is_an_error(environment: dict[str, str], message: str) -> None:
    with pytest.raises(CursusError, match=message):
        remote_store(environment)


def test_command_line_without_a_remote(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    (tmp_path / "data/work/x").mkdir(parents=True)
    (tmp_path / "data/work/x/a").write_bytes(b"abc")
    assert cli.main(["tiles"]) == 0
    assert len(capsys.readouterr().out.splitlines()) == 46
    assert cli.main(["status"]) == 0
    output = capsys.readouterr().out
    assert "not configured" in output
    assert "work/x" in output
    assert cli.main(["store", "push", "work"]) == 1
    assert "no remote store is configured" in capsys.readouterr().err
    with pytest.raises(SystemExit) as caught:
        cli.main(["ingest", "ea-lidar", "--product", "dtm", "--tile", "nowhere"])
    assert caught.value.code == 2
