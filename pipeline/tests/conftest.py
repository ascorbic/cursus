import socket
from pathlib import Path

import httpx
import pytest
from fake_sources import FakeSources
from fakes import FakeS3Client

from cursus_pipeline import fetching, overpass
from cursus_pipeline.store import LayeredStore, LocalStore, S3Store


@pytest.fixture(autouse=True)
def isolated(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """No network, no real data directory, and no credentials from the developer's shell."""

    def refuse(*_: object) -> None:
        raise AssertionError("a test tried to use the network")

    monkeypatch.setattr(socket.socket, "connect", refuse)
    for name in (
        "CURSUS_R2_BUCKET",
        "CURSUS_R2_ENDPOINT",
        "CURSUS_R2_ACCESS_KEY_ID",
        "CURSUS_R2_SECRET_ACCESS_KEY",
        "CLOUDFLARE_API_TOKEN",
        "CLOUDFLARE_ACCOUNT_ID",
    ):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("CURSUS_DATA_DIR", str(tmp_path / "data"))


@pytest.fixture
def local(tmp_path: Path) -> LocalStore:
    return LocalStore(tmp_path / "data")


@pytest.fixture
def bucket() -> FakeS3Client:
    return FakeS3Client()


@pytest.fixture
def remote(bucket: FakeS3Client) -> S3Store:
    return S3Store(bucket, "bucket")


@pytest.fixture
def layered(local: LocalStore, remote: S3Store) -> LayeredStore:
    return LayeredStore(local, remote)


@pytest.fixture
def sources(monkeypatch: pytest.MonkeyPatch) -> FakeSources:
    """The data services, with no waits between attempts."""
    fake = FakeSources()
    headers = fetching.http_client().headers

    def client() -> httpx.Client:
        return httpx.Client(transport=httpx.MockTransport(fake), headers=headers)

    monkeypatch.setattr(fetching, "http_client", client)
    monkeypatch.setattr(fetching, "FIRST_DELAY", 0.0)
    monkeypatch.setattr(overpass, "PAUSE", 0.0)
    return fake
