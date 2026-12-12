"""Blocks wider than the text, comments on pictures, databases shown in their parent."""

from __future__ import annotations

from app.services.document import sanitize_document, without_comment_marks
from tests.test_databases import make_database

IMAGE = "ab" * 16


def blocks(*nodes: dict) -> dict:
    return {"type": "doc", "content": list(nodes)}


def text(value: str) -> dict:
    return {"type": "paragraph", "content": [{"type": "text", "text": value}]}


def kinds(client, page_id: int) -> list[str]:
    content = client.get(f"/api/pages/{page_id}").json()["content"]["content"]
    return [block["type"] for block in content]


# -- widths -----------------------------------------------------------------------------


def test_pictures_frames_cards_and_videos_keep_a_checked_width():
    cleaned = sanitize_document(
        blocks(
            {"type": "image", "attrs": {"attachmentId": IMAGE, "width": 180}},
            {"type": "image", "attrs": {"attachmentId": IMAGE, "width": 3}},
            {"type": "embed", "attrs": {"url": "https://example.com", "width": 175.6}},
            {"type": "embed", "attrs": {"url": "https://example.com", "width": "200"}},
            {"type": "embed", "attrs": {"url": "https://example.com", "width": "wide"}},
            {"type": "embed", "attrs": {"url": "https://example.com", "width": float("nan")}},
            {"type": "bookmark", "attrs": {"url": "https://example.com", "width": 9999}},
            {"type": "video", "attrs": {"attachmentId": IMAGE, "width": True}},
            {"type": "audio", "attrs": {"attachmentId": IMAGE, "width": 150}},
            {
                "type": "attachment",
                "attrs": {"attachmentId": IMAGE, "name": "a.pdf", "preview": True, "width": 140},
            },
        )
    )
    image, small, embed, as_text, word, nan, bookmark, video, audio, file = (
        node["attrs"] for node in cleaned["content"][:10]
    )
    assert (image["width"], small["width"]) == (180, 10)
    # A width read back from Markdown is text; anything else that is no number is dropped.
    assert (embed["width"], as_text["width"], word["width"], nan["width"]) == (175, 200, None, None)
    assert bookmark["width"] == 250
    assert video["width"] is None
    # Sound has no width at all.
    assert "width" not in audio
    assert file["width"] == 140 and file["preview"] is True
    # Cleaning twice changes nothing.
    assert sanitize_document(cleaned) == cleaned


# -- comments on a picture --------------------------------------------------------------


def test_a_picture_keeps_the_id_of_its_discussion(alice):
    page = alice.create_page("Album")
    picture = alice.upload(page["id"]).json()["id"]
    content = blocks(
        {"type": "image", "attrs": {"attachmentId": picture, "comment": "cpic1234"}},
        {"type": "image", "attrs": {"attachmentId": picture, "comment": "no spaces!"}},
        {"type": "image", "attrs": {"attachmentId": picture, "comment": 7}},
    )
    saved = alice.put(
        f"/api/pages/{page['id']}/content", json={"content": content, "base_revision": 1}
    )
    assert saved.status_code == 200, saved.text
    stored = alice.get(f"/api/pages/{page['id']}").json()["content"]["content"]
    assert [node["attrs"]["comment"] for node in stored[:3]] == ["cpic1234", None, None]

    url = f"/api/pages/{page['id']}/comments"
    made = alice.post(
        url, json={"body": "Crop it", "thread": "cpic1234", "kind": "text", "quote": "Image"}
    ).json()
    assert made["threads"][0]["key"] == "cpic1234" and made["threads"][0]["quote"] == "Image"

    # A copy of the page starts without discussions: its pictures too.
    copy = alice.post(f"/api/pages/{page['id']}/duplicate").json()
    copied = alice.get(f"/api/pages/{copy['id']}").json()["content"]["content"]
    assert copied[0]["attrs"]["comment"] is None
    assert copied[0]["attrs"]["attachmentId"]
    assert alice.get(f"/api/pages/{copy['id']}/comments").json()["threads"] == []


def test_removing_comment_marks_leaves_the_rest_of_a_picture():
    doc = blocks(
        {
            "type": "image",
            "attrs": {"attachmentId": IMAGE, "width": 150, "comment": "cpic1234"},
        }
    )
    cleaned = without_comment_marks(doc)
    assert cleaned["content"][0]["attrs"] == {
        "attachmentId": IMAGE,
        "width": 150,
        "comment": None,
    }
    # The original is not touched.
    assert doc["content"][0]["attrs"]["comment"] == "cpic1234"


# -- a database shown in its parent page ------------------------------------------------


def put_content(client, page_id: int, content: dict) -> None:
    revision = client.get(f"/api/pages/{page_id}").json()["revision"]
    saved = client.put(
        f"/api/pages/{page_id}/content", json={"content": content, "base_revision": revision}
    )
    assert saved.status_code == 200, saved.text


def test_a_database_page_can_be_shown_in_its_parent_and_back(alice):
    host = alice.create_page("Host")
    database = make_database(alice, "Tasks", parent_id=host["id"])
    url = f"/api/databases/{database['id']}/placement"
    link = {"type": "pageLink", "attrs": {"pageId": database["id"]}}
    put_content(alice, host["id"], blocks(text("Before"), link, text("After")))

    detail = alice.get(f"/api/pages/{database['id']}").json()
    assert detail["placement"] == {"parent_id": host["id"], "inline": False, "can_change": True}
    before = alice.get(f"/api/pages/{host['id']}").json()["revision"]
    versions_before = len(alice.get(f"/api/pages/{host['id']}/versions").json())

    turned = alice.put(url, json={"inline": True})
    assert turned.status_code == 200, turned.text
    assert turned.json() == {"parent_id": host["id"], "revision": before + 1, "inline": True}
    # The link became the database itself, where the link was.
    stored = alice.get(f"/api/pages/{host['id']}").json()
    assert [b["type"] for b in stored["content"]["content"]] == [
        "paragraph",
        "database",
        "paragraph",
    ]
    assert stored["content"]["content"][1]["attrs"] == {"pageId": database["id"]}
    assert stored["revision"] == before + 1
    assert alice.get(f"/api/pages/{database['id']}").json()["placement"]["inline"] is True
    # The parent's history has the state before, so it can be taken back.
    assert len(alice.get(f"/api/pages/{host['id']}/versions").json()) == versions_before + 1

    # Asking again changes nothing.
    again = alice.put(url, json={"inline": True}).json()
    assert again["revision"] == before + 1
    assert len(alice.get(f"/api/pages/{host['id']}/versions").json()) == versions_before + 1

    back = alice.put(url, json={"inline": False}).json()
    assert back == {"parent_id": host["id"], "revision": before + 2, "inline": False}
    assert kinds(alice, host["id"]) == ["paragraph", "pageLink", "paragraph"]
    # The rows are untouched by all of this.
    assert alice.get(f"/api/databases/{database['id']}").status_code == 200


def test_a_database_not_mentioned_in_its_parent_is_added_at_the_end(alice):
    host = alice.create_page("Host")
    database = make_database(alice, "Tasks", parent_id=host["id"])
    put_content(alice, host["id"], blocks(text("Only text")))
    url = f"/api/databases/{database['id']}/placement"
    assert alice.put(url, json={"inline": True}).status_code == 200
    assert kinds(alice, host["id"]) == ["paragraph", "database", "paragraph"]
    # A link inside a toggle is found as well.
    other = make_database(alice, "Deep", parent_id=host["id"])
    put_content(
        alice,
        host["id"],
        blocks(
            {
                "type": "details",
                "attrs": {"open": True, "level": 0},
                "content": [
                    {"type": "detailsSummary", "content": [{"type": "text", "text": "More"}]},
                    {
                        "type": "detailsContent",
                        "content": [{"type": "pageLink", "attrs": {"pageId": other["id"]}}],
                    },
                ],
            }
        ),
    )
    assert alice.put(f"/api/databases/{other['id']}/placement", json={"inline": True}).json()[
        "inline"
    ]
    toggle = alice.get(f"/api/pages/{host['id']}").json()["content"]["content"][0]
    assert toggle["content"][1]["content"][0] == {
        "type": "database",
        "attrs": {"pageId": other["id"]},
    }


def test_only_who_may_edit_the_parent_changes_where_a_database_is_shown(alice, bob):
    host = alice.create_page("Host")
    database = make_database(alice, "Tasks", parent_id=host["id"])
    url = f"/api/databases/{database['id']}/placement"
    link = {"type": "pageLink", "attrs": {"pageId": database["id"]}}
    put_content(alice, host["id"], blocks(link))

    # Not shared at all: there is no such database.
    assert bob.put(url, json={"inline": True}).status_code == 404
    # Only the database is shared: its parent stays out of reach and unnamed.
    alice.put(f"/api/pages/{database['id']}/shares/{bob.user_id}", json={"role": "editor"})
    assert bob.get(f"/api/pages/{database['id']}").json()["placement"] is None
    assert bob.put(url, json={"inline": True}).status_code == 422
    assert kinds(alice, host["id"]) == ["pageLink", "paragraph"]
    # A reader of the parent sees how it is shown but cannot change it.
    alice.put(f"/api/pages/{host['id']}/shares/{bob.user_id}", json={"role": "viewer"})
    seen = bob.get(f"/api/pages/{database['id']}").json()["placement"]
    assert seen == {"parent_id": host["id"], "inline": False, "can_change": False}
    assert bob.put(url, json={"inline": True}).status_code == 403
    assert kinds(alice, host["id"]) == ["pageLink", "paragraph"]
    # An editor of the parent can.
    alice.put(f"/api/pages/{host['id']}/shares/{bob.user_id}", json={"role": "editor"})
    assert bob.put(url, json={"inline": True}).status_code == 200
    assert kinds(alice, host["id"]) == ["database", "paragraph"]

    # A locked parent is not changed by anybody.
    alice.patch(f"/api/pages/{host['id']}", json={"locked": True})
    assert alice.get(f"/api/pages/{database['id']}").json()["placement"]["can_change"] is False
    assert alice.put(url, json={"inline": False}).status_code == 423
    assert kinds(alice, host["id"]) == ["database", "paragraph"]


def test_placement_needs_a_database_inside_an_ordinary_page(alice):
    top = make_database(alice, "Top level")
    assert alice.get(f"/api/pages/{top['id']}").json()["placement"] is None
    assert (
        alice.put(f"/api/databases/{top['id']}/placement", json={"inline": True}).status_code == 422
    )
    # An ordinary page is not a database; nor is a row.
    page = alice.create_page("Plain")
    assert alice.get(f"/api/pages/{page['id']}").json()["placement"] is None
    assert (
        alice.put(f"/api/databases/{page['id']}/placement", json={"inline": True}).status_code
        == 404
    )
    row = alice.post(f"/api/databases/{top['id']}/rows", json={"title": "Row"}).json()
    assert (
        alice.put(f"/api/databases/{row['id']}/placement", json={"inline": True}).status_code == 404
    )
    # A database inside a row can be shown in that row.
    inner = make_database(alice, "Inner", parent_id=row["id"])
    assert (
        alice.put(f"/api/databases/{inner['id']}/placement", json={"inline": True}).status_code
        == 200
    )
    assert kinds(alice, row["id"]) == ["database", "paragraph"]
    # The body is checked.
    assert alice.put(f"/api/databases/{inner['id']}/placement", json={}).status_code == 422
    assert (
        alice.put(
            f"/api/databases/{inner['id']}/placement", json={"inline": "yes please"}
        ).status_code
        == 422
    )
