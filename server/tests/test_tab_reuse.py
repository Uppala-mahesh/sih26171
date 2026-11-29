"""The agent must land in a tab it can drive, not always spawn a new one.

Opening a fresh tab for every task is what makes the browser feel hijacked: you
ask for something on the page you are already looking at and a new tab appears,
steals focus, and your own tab is left stranded behind it.

These tests pin the tab-selection rule, including the exclusions that keep the
agent away from the operator's cockpit.
"""
import pytest

from server.loop import Task, _is_reusable_tab_url, _user_explicitly_requested_new_tab


@pytest.fixture
def task(monkeypatch):
    t = Task("open example.com and read the heading")
    return t


def _tabs(*items):
    """Mirror BrowserBridge.request, which already unwraps the ``result`` key."""
    return {"tabs": list(items), "active_tab_id": items[0]["id"] if items else None}


def test_only_the_local_drishiti_cockpit_is_excluded_from_reuse():
    assert not _is_reusable_tab_url("http://127.0.0.1:8787/cockpit")
    assert not _is_reusable_tab_url("http://localhost:8787/cockpit/tasks")
    assert _is_reusable_tab_url("https://example.com/cockpit")
    assert not _is_reusable_tab_url("chrome://extensions/")


def test_new_tab_is_opt_in_and_negative_instructions_are_respected():
    assert not _user_explicitly_requested_new_tab("go to Flipkart and then read the news")
    assert _user_explicitly_requested_new_tab("open the product in a new tab")
    assert not _user_explicitly_requested_new_tab("do not open a new tab")


class TestLandingReusesAnExistingTab:
    @pytest.mark.asyncio
    async def test_reuses_the_active_http_tab(self, task, monkeypatch):
        from server import loop as loop_mod

        calls = []

        async def fake_request(op, args, task_id=None, **kw):
            calls.append((op, args))
            if op == "tabs":
                return _tabs(
                    {"id": 7, "url": "https://example.com/page"},
                    {"id": 8, "url": "https://other.test/"},
                )
            return {"ok": True, "result": {"to": args.get("url"), "tab_id": args.get("tab_id")}}

        async def fake_emit(*a, **kw):
            return None

        monkeypatch.setattr(loop_mod.bridge, "request", fake_request)
        monkeypatch.setattr(loop_mod.bus, "emit", fake_emit)

        await task._land_on("https://example.com/next")

        navs = [c for c in calls if c[0] == "navigate"]
        assert navs, "expected the agent to navigate an existing tab"
        assert navs[0][1]["tab_id"] == 7
        assert not [c for c in calls if c[0] == "open_tab"], "must not also open a tab"


class TestLandingNeverStealsTheCockpit:
    @pytest.mark.asyncio
    @pytest.mark.parametrize("tab_url", [
        "http://127.0.0.1:8787/cockpit",
        "http://localhost:8787/cockpit",
        "chrome-extension://abcdef/index.html",
        "about:blank",
        "chrome://settings",
    ])
    async def test_opens_a_new_tab_when_nothing_is_reusable(self, task, monkeypatch, tab_url):
        from server import loop as loop_mod

        calls = []

        async def fake_request(op, args, task_id=None, **kw):
            calls.append((op, args))
            if op == "tabs":
                return _tabs({"id": 7, "url": tab_url})
            return {"ok": True, "result": {}}

        async def fake_emit(*a, **kw):
            return None

        monkeypatch.setattr(loop_mod.bridge, "request", fake_request)
        monkeypatch.setattr(loop_mod.bus, "emit", fake_emit)

        await task._land_on("https://example.com/")

        opens = [c for c in calls if c[0] == "open_tab"]
        assert opens, "a non-reusable tab must not be navigated; open a new one"
        assert not [c for c in calls if c[0] == "navigate"]


class TestLandingDegradesSafely:
    @pytest.mark.asyncio
    async def test_no_tab_list_still_opens_one(self, task, monkeypatch):
        from server.browser_bridge import BridgeError
        from server import loop as loop_mod

        calls = []

        async def fake_request(op, args, task_id=None, **kw):
            calls.append(op)
            if op == "tabs":
                raise BridgeError("no tab list")
            return {"ok": True, "result": {}}

        async def fake_emit(*a, **kw):
            return None

        monkeypatch.setattr(loop_mod.bridge, "request", fake_request)
        monkeypatch.setattr(loop_mod.bus, "emit", fake_emit)

        await task._land_on("https://example.com/")
        assert "open_tab" in calls

    @pytest.mark.asyncio
    async def test_a_disappeared_working_tab_falls_back_to_opening_one_tab(self, task, monkeypatch):
        from server.browser_bridge import BridgeError
        from server import loop as loop_mod

        calls = []
        tab_checks = 0

        async def fake_request(op, args, task_id=None, **kw):
            nonlocal tab_checks
            calls.append(op)
            if op == "tabs":
                tab_checks += 1
                if tab_checks == 1:
                    return _tabs({"id": 7, "url": "https://example.com/"})
                return _tabs()
            if op == "navigate":
                raise BridgeError("tab vanished")
            return {"ok": True, "result": {}}

        async def fake_emit(*a, **kw):
            return None

        monkeypatch.setattr(loop_mod.bridge, "request", fake_request)
        monkeypatch.setattr(loop_mod.bus, "emit", fake_emit)

        await task._land_on("https://example.com/next")
        assert "open_tab" in calls, "a failed reuse must not lose the task"
        assert calls.count("open_tab") == 1

    @pytest.mark.asyncio
    async def test_late_navigation_reply_does_not_open_a_duplicate_tab(self, task, monkeypatch):
        from server.browser_bridge import BridgeError
        from server import loop as loop_mod

        calls = []
        current_url = "https://example.com/"

        async def fake_request(op, args, task_id=None, **kw):
            nonlocal current_url
            calls.append((op, args))
            if op == "tabs":
                return _tabs({"id": 7, "url": current_url})
            if op == "navigate":
                current_url = args["url"]
                raise BridgeError("navigation reply timed out after update")
            return {"ok": True, "result": {}}

        async def fake_emit(*a, **kw):
            return None

        monkeypatch.setattr(loop_mod.bridge, "request", fake_request)
        monkeypatch.setattr(loop_mod.bus, "emit", fake_emit)

        await task._land_on("https://news.example/")

        assert current_url == "https://news.example/"
        assert not [call for call in calls if call[0] == "open_tab"]
        assert len([call for call in calls if call[0] == "navigate"]) == 1

    @pytest.mark.asyncio
    async def test_navigation_failure_keeps_existing_tab_instead_of_spawning_another(self, task, monkeypatch):
        from server.browser_bridge import BridgeError
        from server import loop as loop_mod

        calls = []

        async def fake_request(op, args, task_id=None, **kw):
            calls.append(op)
            if op == "tabs":
                return _tabs({"id": 7, "url": "https://example.com/"})
            if op == "navigate":
                raise BridgeError("navigation rejected")
            return {"ok": True, "result": {}}

        async def fake_emit(*a, **kw):
            return None

        monkeypatch.setattr(loop_mod.bridge, "request", fake_request)
        monkeypatch.setattr(loop_mod.bus, "emit", fake_emit)

        with pytest.raises(BridgeError, match="no extra tab was opened"):
            await task._land_on("https://example.com/next")

        assert calls.count("navigate") == 2
        assert "open_tab" not in calls

    @pytest.mark.asyncio
    async def test_open_tab_action_reuses_current_tab_unless_user_requests_new_tab(self, task, monkeypatch):
        from server import loop as loop_mod
        from server.schemas import ActionProposal, Observation

        calls = []

        async def fake_request(op, args, task_id=None, **kw):
            calls.append((op, args))
            return {"ok": True, "result": {}}

        async def fake_emit(*a, **kw):
            return None

        monkeypatch.setattr(loop_mod.bridge, "request", fake_request)
        monkeypatch.setattr(loop_mod.bus, "emit", fake_emit)
        action = ActionProposal.model_validate({
            "action": "open_tab",
            "params": {"url": "https://news.example/"},
        })

        await task.execute(action, Observation(url="https://shop.example/"))

        assert calls[0][0] == "open_tab"
        assert calls[0][1]["reuse_current"] is True

        new_tab_task = Task("open the news site in a new tab")
        await new_tab_task.execute(action, Observation(url="https://shop.example/"))
        assert calls[1][1]["reuse_current"] is False

    @pytest.mark.asyncio
    async def test_no_url_is_a_no_op(self, task, monkeypatch):
        from server import loop as loop_mod

        calls = []

        async def fake_request(op, args, task_id=None, **kw):
            calls.append(op)
            return {"ok": True, "result": {}}

        monkeypatch.setattr(loop_mod.bridge, "request", fake_request)

        await task._land_on("")
        assert calls == []
