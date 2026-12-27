"""Explicit entry points for trusted optional Python integrations."""

from importlib.metadata import entry_points


_GROUPS = {"dataset": "inferbench.datasets", "metric": "inferbench.metrics",
           "tracker": "inferbench.trackers", "endpoint": "inferbench.endpoints",
           "transport": "inferbench.transports"}


def list_plugins():
    """List installed plugin names without importing their modules."""
    return {kind: sorted({p.name for p in entry_points(group=group)})
            for kind, group in _GROUPS.items()}


def load_plugin(kind, name):
    """Load only the explicitly selected callable from installed package metadata."""
    if kind not in _GROUPS:
        raise ValueError("Choose a dataset, metric, endpoint, transport or tracker plugin")
    matches = entry_points(group=_GROUPS[kind], name=name)
    if len(matches) != 1:
        raise ValueError(f"Expected one installed {kind} plugin named {name!r}; found {len(matches)}")
    hook = next(iter(matches)).load()
    if not callable(hook):
        raise ValueError(f"The selected {kind} plugin must be callable")
    return hook


def run_workload(workload, *, operations, endpoint, transport, destination):
    """Bind a trusted request/response mapping to a separately selected SDK transport."""
    if type(operations) is not int or operations != workload.preview()["operations"]:
        raise ValueError("Approve the operation count shown in the workload preview")
    if not isinstance(destination, str) or not destination.strip():
        raise ValueError("Select a destination explicitly")
    encode, decode = load_plugin("endpoint", endpoint)(workload.kind)
    if not callable(encode) or not callable(decode):
        raise ValueError("The endpoint plugin must provide encode and decode callables")
    send = load_plugin("transport", transport)(destination)
    if not callable(send):
        raise ValueError("The transport plugin must return a synchronous callable")
    return workload.run(lambda payload: decode(send(encode(payload))), operations=operations)
