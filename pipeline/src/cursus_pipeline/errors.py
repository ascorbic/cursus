"""Errors that the command line reports without a traceback."""


class CursusError(Exception):
    """Base class for expected failures."""


class StoreError(CursusError):
    """A store could not do what was asked. Unless it is an `ObjectError`, assume the worst."""


class ObjectError(StoreError):
    """One object is missing, damaged or not allowed. Others may be fine."""


class DamagedObjectError(ObjectError):
    """An object's bytes do not match its recorded hash."""


class ImmutableObjectError(ObjectError):
    """Something tried to change an object under `source/`."""


class TaskError(CursusError):
    """A task is declared wrongly, or did not produce what it declared."""


class IngestError(CursusError):
    """A source could not be fetched, or what was fetched is not what was expected."""
