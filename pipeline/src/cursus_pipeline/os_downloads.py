"""The Ordnance Survey's service for downloading its open data products."""

import json
import re
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any

import httpx

from cursus_pipeline.fetching import Fetcher, ServiceError, TransientError, md5_of
from cursus_pipeline.tasks import Json

SERVICE = "https://api.os.uk/downloads/v1/products"
MAX_ANSWER_BYTES = 1_000_000


def fetch(
    fetcher: Fetcher,
    path: Path,
    *,
    product: str,
    title: str,
    release: str,
    area: str,
    format_: str,
    limit: int,
) -> dict[str, Json]:
    """Download the file of a product for an area, and check it against the published MD5.

    The service only ever has the latest release, so any but the one expected is an error.
    """
    service = f"{SERVICE}/{product}"

    def request(deadline: float) -> dict[str, Json]:
        described = _ask(fetcher, service, deadline)
        if not isinstance(described, dict) or described.get("id") != product:
            raise ServiceError("the product description has changed shape")
        if described.get("version") != release:
            raise ServiceError(
                f"the service now has release {described.get('version')}, not {release}: "
                "the new one needs adding here"
            )
        listing = f"{service}/downloads?{httpx.QueryParams({'area': area})}"
        size, md5, url = _find(_ask(fetcher, listing, deadline), service, area, format_)
        retrieval = fetcher.download(
            url, path, limit=limit, deadline=deadline, follow_redirects=True
        )
        if (actual := path.stat().st_size) != size:
            raise TransientError(f"got {actual} bytes of {size}")
        if (digest := md5_of(path)) != md5:
            raise TransientError(f"the download is damaged: its MD5 is {digest}, not {md5}")
        return {**retrieval, "published_md5": md5}

    return fetcher.retry(request, f"fetch {title} for {area}")


def _ask(fetcher: Fetcher, url: str, deadline: float) -> Any:  # noqa: ANN401 (unchecked JSON)
    with TemporaryDirectory(prefix="cursus-") as directory:
        path = Path(directory) / "answer.json"
        fetcher.download(url, path, limit=MAX_ANSWER_BYTES, deadline=deadline)
        try:
            return json.loads(path.read_bytes())
        except ValueError as error:
            raise ServiceError(f"{url} did not return JSON") from error


def _find(
    entries: Any,  # noqa: ANN401
    service: str,
    area: str,
    format_: str,
) -> tuple[int, str, str]:
    try:
        (entry,) = (each for each in entries if (each["format"], each["area"]) == (format_, area))
        size, md5, url = entry["size"], entry["md5"], entry["url"]
        if type(size) is not int or not re.fullmatch(r"[0-9a-f]{32}", md5):
            raise ValueError(f"size {size!r} and MD5 {md5!r}")
        if not url.startswith(f"{service}/downloads?"):
            raise ValueError(f"unexpected download address {url!r}")
    except (AttributeError, KeyError, TypeError, ValueError) as error:
        raise ServiceError(
            f"the list of downloads for {area} has changed shape ({type(error).__name__}: {error})"
        ) from error
    return size, md5, url
