from __future__ import annotations

from ._client import ReadTransport
from ._errors import ContractError, DecodeError, EncodeError, SDKError
from ._events import CanonicalMixin, EventBase
from ._generated import CONTRACT_VERSION
from ._generated import *
from ._generated import __all__ as _generated_all
from ._routing import (
    ADMIN_ONLY_METHODS,
    CORE_ONLY_METHODS,
    ROUTING,
    ROUTING_SPEC_FINGERPRINT,
    SHARED_METHODS,
    contracts_for_method,
    method_routes_to,
)
from ._xdr import ContractEvent, decode_contract_event


__version__ = CONTRACT_VERSION
__all__ = [
    *_generated_all,
    "ADMIN_ONLY_METHODS",
    "CORE_ONLY_METHODS",
    "CanonicalMixin",
    "ContractError",
    "ContractEvent",
    "DecodeError",
    "EncodeError",
    "EventBase",
    "ROUTING",
    "ROUTING_SPEC_FINGERPRINT",
    "ReadTransport",
    "SDKError",
    "SHARED_METHODS",
    "contracts_for_method",
    "decode_contract_event",
    "method_routes_to",
    "__version__",
]
