"""A finished task must stop appearing as the active browser run."""
import pytest

from server.loop import Registry, Task


@pytest.mark.asyncio
@pytest.mark.parametrize("raises", [False, True])
async def test_registry_releases_active_task_after_completion_or_failure(monkeypatch, raises):
    async def fake_run(self):
        self.state = "FAILED" if raises else "COMPLETED"
        if raises:
            raise RuntimeError("simulated task failure")

    monkeypatch.setattr(Task, "run", fake_run)
    registry = Registry()

    task = await registry.start("read the current page")
    runner = registry._running
    assert registry.active_task_id == task.task_id
    assert runner is not None

    if raises:
        with pytest.raises(RuntimeError, match="simulated task failure"):
            await runner
    else:
        await runner

    assert registry.active_task_id is None
    assert registry._running is None
    assert registry.get(task.task_id) is task
