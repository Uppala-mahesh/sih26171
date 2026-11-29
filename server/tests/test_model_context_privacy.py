"""Provider-wire regression tests for sensitive browser metadata."""
from __future__ import annotations

import json

import httpx
import pytest

from server import llm, loop as task_loop, reasoner
from server.schemas import InteractiveElement, Observation, Plan, PlanStep, TabInfo


@pytest.mark.asyncio
async def test_provider_request_withholds_full_urls_and_titles(monkeypatch):
    sent_bodies = []
    provider_response = {
        "action": "finish",
        "params": {"summary": "done"},
        "reason": "done",
        "confidence": 0.9,
    }

    async def capture_request(request):
        sent_bodies.append(await request.aread())
        return httpx.Response(
            200,
            json={"choices": [{"message": {"content": json.dumps(provider_response)}}]},
        )

    client = httpx.AsyncClient(transport=httpx.MockTransport(capture_request))
    monkeypatch.setattr(llm, "client", lambda: client)
    provider = llm.OpenAICompatible(
        "test", "https://model.test/v1", ["test-key"],
        ["test-model"], ["test-model"],
    )

    async def captured_llm_call(role, system, user, **_kwargs):
        text, error, _retry = await provider._attempt(
            "test-model", "test-key", system, user,
        )
        if error or text is None:
            raise AssertionError(error or "provider returned no content")
        return json.loads(text)

    monkeypatch.setattr(reasoner.llm, "call", captured_llm_call)
    observation = Observation(
        url=("https://url-user-canary:url-pass-canary@private.example/"
             "URL_PATH_CANARY?token=URL_QUERY_CANARY#URL_FRAGMENT_CANARY"),
        title="TITLE_PERSON_CANARY",
        page_text="A public page with no private content.",
        interactive_elements=[
            InteractiveElement(
                eid="e1", nid="abc123", role="link", name="Continue",
                href=("https://link.example/LINK_PATH_CANARY"
                      "?session=LINK_QUERY_CANARY#LINK_FRAGMENT_CANARY"),
                box=[0, 0, 100, 30],
            ),
        ],
        tabs=[
            TabInfo(
                tab_id=7,
                url=("https://tab-user-canary:tab-pass-canary@tabs.example/"
                     "TAB_PATH_CANARY?secret=TAB_QUERY_CANARY#TAB_FRAGMENT_CANARY"),
                title="TAB_TITLE_CANARY",
                active=True,
            ),
        ],
        user_tab_note=(
            "the user is looking at a different tab "
            "(https://NOTE_HOST_CANARY/NOTE_PATH_CANARY?secret=NOTE_QUERY_CANARY)"
        ),
    )

    try:
        result = await reasoner.propose(
            "Summarize the public page",
            Plan(objective="Summarize the public page",
                 steps=[PlanStep(n=1, goal="Read the page", done_when="answer")]),
            observation, [], "task-egress-test", 1,
        )
    finally:
        await client.aclose()

    assert result.action == "finish"
    assert len(sent_bodies) == 1
    wire = sent_bodies[0].decode("utf-8")
    for canary in (
        "url-user-canary", "url-pass-canary", "URL_PATH_CANARY",
        "URL_QUERY_CANARY", "URL_FRAGMENT_CANARY", "TITLE_PERSON_CANARY",
        "tab-user-canary", "tab-pass-canary", "TAB_PATH_CANARY",
        "TAB_QUERY_CANARY", "TAB_FRAGMENT_CANARY", "TAB_TITLE_CANARY",
        "LINK_PATH_CANARY", "LINK_QUERY_CANARY", "LINK_FRAGMENT_CANARY",
        "NOTE_HOST_CANARY", "NOTE_PATH_CANARY", "NOTE_QUERY_CANARY",
    ):
        assert canary not in wire

    body = json.loads(wire)
    user_payload = json.loads(body["messages"][1]["content"])
    digest = user_payload["observation"]
    assert digest["site_origin"] == "https://private.example"
    assert digest["tabs"][0]["site_origin"] == "https://tabs.example"
    assert digest["elements"][0]["link_origin"] == "https://link.example"
    assert "different tab" in digest["WARNING_about_which_page_this_is"]
    assert "title" not in digest
    assert "url" not in digest


def test_model_site_origin_keeps_local_fixture_port_but_drops_path_and_query():
    assert reasoner._model_site_origin(
        "http://127.0.0.1:8787/fixtures/pii?private=yes"
    ) == "http://127.0.0.1:8787"
    assert reasoner._model_site_origin("http://[::1]:8787/private") == "http://[::1]:8787"
    assert reasoner._model_site_origin("chrome://settings/privacy") == "[URL WITHHELD]"


@pytest.mark.asyncio
async def test_pdf_text_is_redacted_before_provider_request(monkeypatch):
    sent_bodies = []
    provider_response = {
        "action": "finish",
        "params": {"summary": "done"},
        "reason": "done",
        "confidence": 0.9,
    }

    async def capture_request(request):
        sent_bodies.append(await request.aread())
        return httpx.Response(
            200,
            json={"choices": [{"message": {"content": json.dumps(provider_response)}}]},
        )

    client = httpx.AsyncClient(transport=httpx.MockTransport(capture_request))
    monkeypatch.setattr(llm, "client", lambda: client)
    monkeypatch.setattr(
        llm, "CHAIN",
        [llm.OpenAICompatible("test", "https://model.test/v1", ["test-key"],
                              ["test-model"], ["test-model"])],
    )
    monkeypatch.setattr(
        task_loop.documents, "extract_pdf_text",
        lambda _data: {
            "text": "Public notice. Contact pdf-private-canary@example.com.",
            "pages": 1, "pages_with_text": 1, "bytes": 100,
        },
    )

    async def fetch_document(op, _args, **_kwargs):
        assert op == "fetch_document"
        return {"data": "PDF_BYTES"}

    async def no_event(*_args, **_kwargs):
        return None

    monkeypatch.setattr(task_loop.bridge, "request", fetch_document)
    monkeypatch.setattr(llm.bus, "emit", no_event)

    task = task_loop.Task("Summarize the document")
    observation = Observation(
        url="https://documents.example/private/ACCOUNT_PATH_CANARY",
        page_kind="pdf",
    )
    try:
        await task._read_document_if_needed(observation)
        assert "pdf-private-canary@example.com" not in observation.page_text
        assert "Public notice." in observation.page_text
        await reasoner.propose(
            "Summarize the document",
            Plan(objective="Summarize the document",
                 steps=[PlanStep(n=1, goal="Read it", done_when="answer")]),
            observation, [], "task-pdf-egress-test", 1,
        )
    finally:
        await client.aclose()

    assert len(sent_bodies) == 1
    wire = sent_bodies[0].decode("utf-8")
    assert "pdf-private-canary@example.com" not in wire
    assert "ACCOUNT_PATH_CANARY" not in wire
    assert "[REDACTED:EMAIL]" in wire


@pytest.mark.asyncio
async def test_unmasked_screenshot_is_withheld_before_vision_call(monkeypatch):
    async def capture_any(op, _args, **_kwargs):
        assert op == "capture_any"
        return {
            "screenshot": "RAW_IMAGE_CANARY",
            "url": "https://private.example/RAW_URL_CANARY",
            "masked": False,
            "mask_note": "content script could not run",
        }

    async def unexpected_vision_call(*_args, **_kwargs):
        raise AssertionError("an unmasked screenshot must not reach a model")

    monkeypatch.setattr(task_loop.bridge, "request", capture_any)
    monkeypatch.setattr(task_loop.llm, "call_vision", unexpected_vision_call)

    task = task_loop.Task("Read the page")
    observation = await task._read_by_sight(
        Observation(url="https://private.example/RAW_URL_CANARY")
    )

    assert task.last_screenshot is None
    assert observation.screenshot_error == "unmasked screenshot withheld before model call"
    assert observation.mask_note == "content script could not run"
    assert observation.perception_verdict == "DEGRADED"


@pytest.mark.asyncio
async def test_masked_sight_request_omits_full_page_url(monkeypatch):
    sent_bodies = []
    provider_response = {"text": "Public page text.", "note": ""}

    async def capture_request(request):
        sent_bodies.append(await request.aread())
        return httpx.Response(
            200,
            json={"choices": [{"message": {"content": json.dumps(provider_response)}}]},
        )

    client = httpx.AsyncClient(transport=httpx.MockTransport(capture_request))
    monkeypatch.setattr(llm, "client", lambda: client)
    monkeypatch.setattr(
        llm, "CHAIN",
        [llm.OpenAICompatible("test", "https://model.test/v1", ["test-key"],
                              ["test-model"], ["test-model"])],
    )

    async def capture_any(op, _args, **_kwargs):
        assert op == "capture_any"
        return {
            "screenshot": "MASKED_IMAGE_CANARY",
            "url": "https://private.example/IMAGE_PATH_CANARY?key=IMAGE_QUERY_CANARY",
            "masked": True,
            "mask_note": "sensitive regions were blacked out",
        }

    async def no_event(*_args, **_kwargs):
        return None

    monkeypatch.setattr(task_loop.bridge, "request", capture_any)
    monkeypatch.setattr(llm.bus, "emit", no_event)

    task = task_loop.Task("Read the page")
    observation = await task._read_by_sight(
        Observation(url="https://private.example/OBS_URL_PATH_CANARY")
    )
    try:
        assert observation.page_text == "Public page text."
    finally:
        await client.aclose()

    assert len(sent_bodies) == 1
    wire = sent_bodies[0].decode("utf-8")
    assert "private.example" not in wire
    assert "IMAGE_PATH_CANARY" not in wire
    assert "IMAGE_QUERY_CANARY" not in wire
    assert "OBS_URL_PATH_CANARY" not in wire
    assert "MASKED_IMAGE_CANARY" in wire
