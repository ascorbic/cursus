"""Stand-ins for remote services."""

from collections.abc import Callable
from io import BytesIO
from typing import Any, BinaryIO

from botocore.exceptions import ClientError


def client_error(code: str, operation: str = "Operation") -> ClientError:
    return ClientError({"Error": {"Code": code}}, operation)


class FakeS3Client:
    """The S3 operations the store uses, over a dictionary, with conditional writes as R2 has."""

    def __init__(self) -> None:
        self.objects: dict[str, tuple[bytes, dict[str, str]]] = {}
        self.pending: dict[str, tuple[dict[str, str], dict[int, bytes]]] = {}
        self.uploads = 0
        self.downloads = 0
        # Called just before an upload is committed, to interleave another writer.
        self.before_commit: Callable[[], object] | None = None

    def damage(self, key: str) -> None:
        """Change an object's bytes without changing the hash recorded for it."""
        self.objects[key] = (b"damaged", self.objects[key][1])

    def _commit(self, key: str, content: bytes, metadata: dict[str, str], only_new: bool) -> None:
        if hook := self.before_commit:
            self.before_commit = None
            hook()
        if only_new and key in self.objects:
            raise client_error("PreconditionFailed", "PutObject")
        self.uploads += 1
        self.objects[key] = (content, metadata)

    def head_object(self, *, Bucket: str, Key: str) -> dict[str, Any]:
        if Key not in self.objects:
            raise client_error("404", "HeadObject")
        content, metadata = self.objects[Key]
        return {"ContentLength": len(content), "Metadata": metadata}

    def get_object(self, *, Bucket: str, Key: str) -> dict[str, Any]:
        if Key not in self.objects:
            raise client_error("NoSuchKey", "GetObject")
        self.downloads += 1
        return {"Body": BytesIO(self.objects[Key][0])}

    def put_object(
        self, *, Bucket: str, Key: str, Body: BinaryIO, Metadata: dict[str, str], **condition: str
    ) -> None:
        self._commit(Key, Body.read(), Metadata, condition == {"IfNoneMatch": "*"})

    def create_multipart_upload(
        self, *, Bucket: str, Key: str, Metadata: dict[str, str]
    ) -> dict[str, str]:
        upload = f"upload-{len(self.pending)}-{self.uploads}"
        self.pending[upload] = (Metadata, {})
        return {"UploadId": upload}

    def upload_part(
        self, *, Bucket: str, Key: str, UploadId: str, PartNumber: int, Body: bytes
    ) -> dict[str, str]:
        self.pending[UploadId][1][PartNumber] = Body
        return {"ETag": str(PartNumber)}

    def complete_multipart_upload(
        self,
        *,
        Bucket: str,
        Key: str,
        UploadId: str,
        MultipartUpload: dict[str, Any],
        **condition: str,
    ) -> None:
        metadata, parts = self.pending[UploadId]
        content = b"".join(parts[part["PartNumber"]] for part in MultipartUpload["Parts"])
        self._commit(Key, content, metadata, condition == {"IfNoneMatch": "*"})
        del self.pending[UploadId]

    def abort_multipart_upload(self, *, Bucket: str, Key: str, UploadId: str) -> None:
        del self.pending[UploadId]

    def get_paginator(self, _: str) -> "FakeS3Client":
        return self

    def paginate(self, *, Bucket: str, Prefix: str) -> list[dict[str, Any]]:
        keys = sorted(key for key in self.objects if key.startswith(Prefix))
        # One object a page, and an empty last page as S3 may send.
        return [{"Contents": [{"Key": k, "Size": len(self.objects[k][0])}]} for k in keys] + [{}]
