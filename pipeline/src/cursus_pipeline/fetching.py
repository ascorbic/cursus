"""Downloading from services that are not ours: retries, limits, and telling data from errors."""

import hashlib
import html
import json
import re
import time
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from functools import partial
from pathlib import Path
from typing import Any, BinaryIO

import httpx

from cursus_pipeline.errors import IngestError
from cursus_pipeline.tasks import Json

USER_AGENT = "cursus-pipeline"
# For servers that are not to be told who is asking.
GENERIC_AGENT = "geo-data-client/1.0"
# The wait for the first byte can be long when a service does all its work before answering.
TIMEOUT = httpx.Timeout(30.0, read=300.0)

ATTEMPTS = 4
FIRST_DELAY = 5.0
LONGEST_DELAY = 120.0
# Including every attempt and the waits between them.
MAX_SECONDS = 1800.0
SLOW_WINDOW = 60.0
SLOW_BYTES_PER_SECOND = 20_000


class ServiceError(IngestError):
    """A service is unreachable, refused a request, or has changed."""


class TransientError(ServiceError):
    """Something that may go away if the request is repeated."""

    def __init__(self, message: str, retry_after: float | None = None) -> None:
        super().__init__(message)
        self.retry_after = retry_after


def http_client() -> httpx.Client:
    # Plain encoding, so that what is stored is byte for byte what the service sent.
    headers = {"User-Agent": USER_AGENT, "Accept-Encoding": "identity"}
    return httpx.Client(headers=headers, timeout=TIMEOUT)


class Fetcher:
    def __init__(
        self,
        client: httpx.Client,
        sleep: Callable[[float], None] = time.sleep,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.client = client
        self._sleep = sleep
        self._clock = clock

    def retry[T](
        self,
        request: Callable[[float], T],
        action: str,
        attempts: int = ATTEMPTS,
        first_delay: float | None = None,
        longest_delay: float = LONGEST_DELAY,
        max_seconds: float = MAX_SECONDS,
    ) -> T:
        """Call `request` with a deadline until it works, waiting longer after each failure."""
        deadline = self._clock() + max_seconds
        delay = FIRST_DELAY if first_delay is None else first_delay
        for attempt in range(1, attempts + 1):
            try:
                return request(deadline)
            except (httpx.TransportError, TransientError) as error:
                reason = str(error) or type(error).__name__
                wait = min(getattr(error, "retry_after", None) or delay, longest_delay)
                if attempt == attempts or self._clock() + wait > deadline:
                    raise ServiceError(
                        f"could not {action}: {reason} ({attempt} attempts)"
                    ) from error
                self._sleep(wait)
                delay *= 2
            except (httpx.HTTPError, ServiceError) as error:
                raise ServiceError(f"could not {action}: {error}") from error
        raise AssertionError("unreachable")

    def pause(self, seconds: float) -> None:
        """Leave a service alone for a while."""
        self._sleep(seconds)

    def receive(
        self, response: httpx.Response, target: BinaryIO, limit: int, deadline: float
    ) -> None:
        """Copy a response, giving up if it is too big, too slow or too late."""
        total = window_bytes = 0
        window_start = self._clock()
        for chunk in response.iter_bytes():
            total += len(chunk)
            window_bytes += len(chunk)
            if total > limit:
                raise ServiceError(f"the response is larger than the limit of {limit} bytes")
            now = self._clock()
            if now > deadline:
                raise ServiceError("it took longer than the time limit")
            if (elapsed := now - window_start) >= SLOW_WINDOW:
                if window_bytes < SLOW_BYTES_PER_SECOND * elapsed:
                    raise TransientError(
                        f"only {window_bytes} bytes arrived in {elapsed:.0f} seconds"
                    )
                window_start, window_bytes = now, 0
            target.write(chunk)

    def download(
        self,
        url: str,
        path: Path,
        *,
        limit: int,
        deadline: float,
        form: Mapping[str, str] | None = None,
        follow_redirects: bool = False,
    ) -> dict[str, Json]:
        """Stream one response to disk and describe the retrieval. Posts `form` if it is given."""
        retrieved = datetime.now(UTC).isoformat(timespec="seconds")
        with self.client.stream(
            "GET" if form is None else "POST", url, data=form, follow_redirects=follow_redirects
        ) as response:
            check_status(response)
            with path.open("wb") as target:
                self.receive(response, target, limit, deadline)
            headers = {
                name: value for name, value in response.headers.items() if name != "set-cookie"
            }
        # The address asked for: one that it redirects to may be signed and short-lived.
        return {"url": url, "retrieved": retrieved, "headers": headers}


@dataclass(frozen=True)
class Range:
    """Where some bytes are in a file."""

    start: int
    size: int


# What is recorded of an answer that came by way of an address that is signed. Others of its
# headers can have signed addresses in them too.
PLAIN_HEADERS = ("content-length", "content-range", "content-type", "etag", "last-modified")


def fetch_ranges(
    fetcher: Fetcher,
    url: str,
    wanted: Sequence[Range],
    path: Path,
    *,
    limit: int,
    tag: str | None = None,
    signed: bool = False,
) -> dict[str, Json]:
    """Fetch some ranges of a file, one after another, and keep them end to end.

    With a `tag` the file has to be the one that had it. `signed` is for an address that redirects
    to another, which is signed and short-lived.
    """
    retrieved = datetime.now(UTC).isoformat(timespec="seconds")
    headers: dict[str, Json] = {}

    def request(each: Range, target: Path, deadline: float) -> dict[str, Json]:
        last = each.start + each.size - 1
        asked = {"Range": f"bytes={each.start}-{last}", "User-Agent": GENERIC_AGENT}
        with fetcher.client.stream("GET", url, headers=asked, follow_redirects=signed) as response:
            if response.status_code != 206:
                check_status(response)
                raise ServiceError("the server sent the whole file, not the part asked for")
            sent = response.headers.get("content-range", "")
            if not re.fullmatch(rf"bytes {each.start}-{last}/\d+", sent):
                raise ServiceError(f"asked for bytes {each.start}-{last}, and got {sent!r}")
            if tag is not None and response.headers.get("etag") != tag:
                raise ServiceError(f"{url} has changed since its start was mirrored")
            with target.open("wb") as stream:
                fetcher.receive(response, stream, limit, deadline)
            if (size := target.stat().st_size) != each.size:
                raise TransientError(f"got {size} bytes of {each.size}")
            return {
                name: value
                for name, value in response.headers.items()
                if (name in PLAIN_HEADERS if signed else name != "set-cookie")
            }

    with path.open("wb") as whole:
        for each in wanted:
            piece = path.with_suffix(".part")
            headers = fetcher.retry(partial(request, each, piece), f"fetch part of {url}")
            whole.write(piece.read_bytes())
            piece.unlink()
    return {
        "url": url,
        "retrieved": retrieved,
        "ranges": [[each.start, each.size] for each in wanted],
        "headers": headers,
    }


def check_status(response: httpx.Response, not_ready: int | None = None) -> None:
    status = response.status_code
    if status == 200:
        return
    message = f"HTTP {status}"
    if status in {408, 429, not_ready} or status >= 500:
        after = response.headers.get("retry-after", "")
        raise TransientError(message, float(after) if after.isdecimal() else None)
    raise ServiceError(message)


def md5_of(path: Path) -> str:
    """The checksum that services publish beside their files."""
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, lambda: hashlib.md5(usedforsecurity=False)).hexdigest()


def read_json(path: Path) -> dict[str, Any]:
    """Parse a downloaded JSON object, and say what was sent if it is something else."""
    content = path.read_bytes()
    try:
        body = json.loads(content)
    except ValueError as error:
        if content.lstrip().startswith(b"{"):
            raise TransientError(f"the JSON is cut off or damaged: {error}") from error
        raise ServiceError(f"got an error document, not JSON: {summarise(content)}") from error
    if not isinstance(body, dict):
        raise ServiceError(f"the response has changed shape: {type(body).__name__}, not an object")
    return body


def summarise(content: bytes) -> str:
    """The readable part of an error document, on one line."""
    text = content[:20_000].decode("utf-8", "replace")
    text = re.sub(r"(?s)<(head|style|script)\b.*?</\1>|<[^>]*>", " ", text)
    return " ".join(html.unescape(text).split())[:300] or "an empty document"
