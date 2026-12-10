"""Preferences, deleting accounts, comments, relations, the new views of a database."""

from __future__ import annotations

from tests.conftest import PASSWORD
from tests.test_databases import make_database, prop

# -- preferences ----------------------------------------------------------------------


def test_everyone_has_their_own_language_dates_and_numbers(alice, bob):
    assert alice.bootstrap()["user"]["prefs"] == {
        "language": "en",
        "date_style": "dots",
        "thousands": "space",
        "decimal": "comma",
    }
    saved = alice.patch("/api/account/prefs", json={"language": "bg", "date_style": "words"})
    assert saved.status_code == 200
    assert saved.json()["language"] == "bg" and saved.json()["date_style"] == "words"
    assert alice.bootstrap()["user"]["prefs"]["language"] == "bg"
    assert bob.bootstrap()["user"]["prefs"]["language"] == "en"
    # The page arrives in the chosen language.
    assert '<html lang="bg">' in alice.get("/").text
    assert '<html lang="en">' in bob.get("/").text


def test_preferences_that_make_no_sense_are_refused(alice):
    assert alice.patch("/api/account/prefs", json={"language": "xx"}).status_code == 422
    assert alice.patch("/api/account/prefs", json={"colour": "red"}).status_code == 422
    # 1,234,5 could not be read by anybody.
    both = alice.patch("/api/account/prefs", json={"thousands": "comma", "decimal": "comma"})
    assert both.status_code == 422
    assert alice.bootstrap()["user"]["prefs"]["thousands"] == "space"
    ok = alice.patch("/api/account/prefs", json={"thousands": "comma", "decimal": "dot"})
    assert ok.json() == {
        "language": "en",
        "date_style": "dots",
        "thousands": "comma",
        "decimal": "dot",
    }


# -- deleting an account -----------------------------------------------------------------


def stored_files(data_dir) -> list:
    return [path for path in (data_dir / "uploads").rglob("*") if path.is_file()]


def test_deleting_an_account_removes_it_with_its_private_pages(admin, alice, bob, data_dir):
    private = alice.create_page("Diary")
    alice.save(private, "nobody else reads this")
    upload = alice.upload(private["id"])
    assert upload.status_code == 201 and len(stored_files(data_dir)) == 1

    team = admin.post("/api/workspaces", json={"name": "Team"}).json()
    admin.put(f"/api/workspaces/{team['id']}/members/{alice.user_id}", json={"role": "editor"})
    shared = alice.create_page("Team notes", workspace_id=team["id"])

    preview = admin.get(f"/api/admin/users/{alice.user_id}/deletion").json()
    assert preview == {"pages": 1, "spaces_removed": [], "spaces_handed_over": []}

    # Only administrators, never yourself.
    assert bob.delete(f"/api/admin/users/{alice.user_id}").status_code == 403
    assert admin.delete(f"/api/admin/users/{admin.user_id}").status_code == 409

    gone = admin.delete(f"/api/admin/users/{alice.user_id}")
    assert gone.status_code == 200 and gone.json()["pages"] == 1
    names = [user["username"] for user in admin.get("/api/admin/users").json()]
    assert "alice" not in names
    # The session ended with the account, and the name is free again.
    assert alice.get("/api/bootstrap").status_code == 401
    assert admin.http.post(
        "/api/auth/login", json={"username": "alice", "password": PASSWORD}
    ).status_code in (401, 403)
    # The private page and its file are gone; what was written for the team stays.
    assert admin.get(f"/api/pages/{private['id']}").status_code == 404
    assert stored_files(data_dir) == []
    kept = admin.get(f"/api/pages/{shared['id']}").json()
    assert kept["title"] == "Team notes" and kept["owner_name"] is None
    # A copy of the database was made before anything was removed.
    snapshots = [path.name for path in (data_dir / "backups" / "auto").glob("*.sqlite3")]
    assert any("before-user-delete" in name for name in snapshots)
    actions = [event["action"] for event in admin.get("/api/admin/audit").json()]
    assert "user.deleted" in actions


def test_a_team_space_is_never_left_without_an_owner(admin, bob, client_factory):
    boss = client_factory("boss", is_admin=True)
    space = boss.post("/api/workspaces", json={"name": "Lab"}).json()
    alone = boss.post("/api/workspaces", json={"name": "Solo"}).json()
    boss.put(f"/api/workspaces/{space['id']}/members/{bob.user_id}", json={"role": "viewer"})
    boss.create_page("Plan", workspace_id=space["id"])
    boss.create_page("Mine", workspace_id=alone["id"])

    preview = admin.get(f"/api/admin/users/{boss.user_id}/deletion").json()
    assert preview["spaces_removed"] == ["Solo"]
    assert preview["spaces_handed_over"] == [{"name": "Lab", "to": "bob"}]
    assert preview["pages"] == 1

    assert admin.delete(f"/api/admin/users/{boss.user_id}").status_code == 200
    spaces = {item["name"]: item["role"] for item in bob.bootstrap()["workspaces"]}
    assert spaces["Lab"] == "owner" and "Solo" not in spaces
    assert [page["title"] for page in bob.bootstrap()["pages"]] == ["Plan"]


def test_the_last_administrator_cannot_be_deleted(admin, client_factory):
    second = client_factory("root2", is_admin=True)
    assert second.delete(f"/api/admin/users/{admin.user_id}").status_code == 200
    assert second.delete(f"/api/admin/users/{second.user_id}").status_code == 409


# -- comments ---------------------------------------------------------------------------


def comment_mark(text: str, key: str) -> dict:
    return {
        "type": "doc",
        "content": [
            {
                "type": "paragraph",
                "content": [
                    {
                        "type": "text",
                        "text": text,
                        "marks": [{"type": "comment", "attrs": {"id": key}}],
                    }
                ],
            }
        ],
    }


def test_a_discussion_about_a_page(alice, bob):
    page = alice.create_page("Plan")
    url = f"/api/pages/{page['id']}/comments"
    assert alice.get(url).json() == {"threads": [], "can_comment": True}

    first = alice.post(url, json={"body": "  Is this final?  "}).json()
    thread = first["threads"][0]
    assert thread["kind"] == "page" and thread["resolved"] is False
    assert [c["body"] for c in thread["comments"]] == ["Is this final?"]
    assert thread["comments"][0]["author"] == "alice"

    # Somebody without access sees nothing; a viewer reads but does not write.
    assert bob.get(url).status_code == 404
    alice.put(f"/api/pages/{page['id']}/shares/{bob.user_id}", json={"role": "viewer"})
    seen = bob.get(url).json()
    assert seen["can_comment"] is False and len(seen["threads"]) == 1
    assert bob.post(url, json={"body": "hi", "thread": thread["key"]}).status_code == 403

    alice.put(f"/api/pages/{page['id']}/shares/{bob.user_id}", json={"role": "editor"})
    reply = bob.post(url, json={"body": "Almost.", "thread": thread["key"]}).json()
    assert [c["author"] for c in reply["threads"][0]["comments"]] == ["alice", "bob"]
    mine, theirs = reply["threads"][0]["comments"][1], reply["threads"][0]["comments"][0]
    assert mine["can_edit"] and mine["can_delete"]
    assert not theirs["can_edit"] and not theirs["can_delete"]

    # Only the author changes a comment.
    assert bob.patch(f"/api/comments/{theirs['id']}", json={"body": "x"}).status_code == 403
    edited = bob.patch(f"/api/comments/{mine['id']}", json={"body": "Almost done."}).json()
    assert edited["threads"][0]["comments"][1]["body"] == "Almost done."
    assert edited["threads"][0]["comments"][1]["edited"] is True
    assert bob.delete(f"/api/comments/{theirs['id']}").status_code == 403
    # The owner of the page may remove anybody's comment.
    left = alice.delete(f"/api/comments/{mine['id']}").json()
    assert [c["author"] for c in left["threads"][0]["comments"]] == ["alice"]


def test_resolving_and_answering_a_discussion(alice):
    page = alice.create_page("Plan")
    url = f"/api/pages/{page['id']}/comments"
    key = alice.post(url, json={"body": "One"}).json()["threads"][0]["key"]
    done = alice.put(f"{url}/{key}/resolved", json={"resolved": True}).json()
    assert done["threads"][0]["resolved"] is True
    assert alice.put(f"{url}/nothing/resolved", json={"resolved": True}).status_code == 404
    # An answer opens it again.
    again = alice.post(url, json={"body": "Wait", "thread": key}).json()
    assert again["threads"][0]["resolved"] is False
    assert alice.delete(f"{url}/{key}").json()["threads"] == []
    assert alice.post(url, json={"body": "   "}).status_code == 422


def test_a_comment_on_a_passage_keeps_its_mark_in_the_document(alice):
    page = alice.create_page("Plan")
    saved = alice.http.put(
        f"/api/pages/{page['id']}/content",
        json={"content": comment_mark("important words", "cabc123"), "base_revision": 1},
        headers={"X-CSRF-Token": alice.csrf},
    )
    assert saved.status_code == 200
    stored = alice.get(f"/api/pages/{page['id']}").json()["content"]
    assert stored["content"][0]["content"][0]["marks"] == [
        {"type": "comment", "attrs": {"id": "cabc123"}}
    ]
    url = f"/api/pages/{page['id']}/comments"
    made = alice.post(
        url,
        json={"body": "Why?", "thread": "cabc123", "kind": "text", "quote": "important  words"},
    ).json()
    assert made["threads"][0] | {"comments": []} == {
        "key": "cabc123",
        "kind": "text",
        "quote": "important words",
        "resolved": False,
        "comments": [],
    }
    # A mark with a made-up id is not kept.
    bad = alice.http.put(
        f"/api/pages/{page['id']}/content",
        json={"content": comment_mark("words", "no spaces!"), "base_revision": 2},
        headers={"X-CSRF-Token": alice.csrf},
    )
    assert bad.status_code == 200
    stored = alice.get(f"/api/pages/{page['id']}").json()["content"]
    assert "marks" not in stored["content"][0]["content"][0]


def test_a_copy_of_a_page_starts_without_discussions(alice):
    page = alice.create_page("Plan")
    alice.http.put(
        f"/api/pages/{page['id']}/content",
        json={"content": comment_mark("words", "cabc123"), "base_revision": 1},
        headers={"X-CSRF-Token": alice.csrf},
    )
    alice.post(f"/api/pages/{page['id']}/comments", json={"body": "?", "thread": "cabc123"})
    copy = alice.post(f"/api/pages/{page['id']}/duplicate").json()
    detail = alice.get(f"/api/pages/{copy['id']}").json()
    assert "marks" not in detail["content"]["content"][0]["content"][0]
    assert alice.get(f"/api/pages/{copy['id']}/comments").json()["threads"] == []


def test_rows_say_how_many_open_comments_they_have(alice):
    database = make_database(alice)
    url = f"/api/databases/{database['id']}"
    row = alice.post(f"{url}/rows", json={"title": "Trip"}).json()
    assert row["comments"] == 0
    comments = f"/api/pages/{row['id']}/comments"
    key = alice.post(comments, json={"body": "one"}).json()["threads"][0]["key"]
    alice.post(comments, json={"body": "two", "thread": key})
    assert alice.get(url).json()["rows"][0]["comments"] == 2
    alice.put(f"{comments}/{key}/resolved", json={"resolved": True})
    assert alice.get(url).json()["rows"][0]["comments"] == 0


# -- page layout -------------------------------------------------------------------------


def test_the_map_of_headings_can_be_switched_off_and_databases_are_wide(alice):
    page = alice.create_page("Plan")
    detail = alice.get(f"/api/pages/{page['id']}").json()
    assert detail["show_toc"] is True and detail["full_width"] is False
    changed = alice.patch(f"/api/pages/{page['id']}", json={"show_toc": False}).json()
    assert changed["show_toc"] is False
    database = make_database(alice)
    detail = alice.get(f"/api/pages/{database['id']}").json()
    assert detail["full_width"] is True
    narrow = alice.patch(f"/api/pages/{database['id']}", json={"full_width": False}).json()
    assert narrow["full_width"] is False


# -- relations and rollups -------------------------------------------------------------------


def relation_to(target: dict, **extra) -> dict:
    return {"id": "prel", "name": "Projects", "type": "relation", "database_id": target["id"]}


def test_a_relation_links_rows_of_another_database(alice):
    projects = make_database(alice, "Projects")
    tasks = make_database(alice, "Tasks")
    p_url, t_url = f"/api/databases/{projects['id']}", f"/api/databases/{tasks['id']}"
    budget = {"id": "pbud", "name": "Budget", "type": "number"}
    alice.patch(p_url, json={"properties": [*projects["properties"], budget]})
    site = alice.post(f"{p_url}/rows", json={"title": "Site", "props": {"pbud": 1200}}).json()
    app = alice.post(f"{p_url}/rows", json={"title": "App", "props": {"pbud": 300}}).json()
    foreign = alice.post(f"{t_url}/rows", json={"title": "not a project"}).json()

    rollup = {
        "id": "proll",
        "name": "Total budget",
        "type": "rollup",
        "relation": "prel",
        "target": "pbud",
        "aggregate": "sum",
    }
    saved = alice.patch(
        t_url, json={"properties": [*tasks["properties"], relation_to(projects), rollup]}
    ).json()
    assert prop(saved, "Projects")["database_id"] == projects["id"]
    assert prop(saved, "Total budget") == rollup
    assert saved["related"][str(projects["id"])]["rows"] == {}

    # Only rows of the other database count; anything else is dropped.
    row = alice.post(
        f"{t_url}/rows",
        json={
            "title": "Design",
            "props": {"prel": [site["id"], foreign["id"], 999999, app["id"], site["id"]]},
        },
    ).json()
    assert row["props"] == {"prel": [site["id"], app["id"]]}
    # A rollup is worked out in the browser; nothing is stored for it.
    row = alice.patch(f"{t_url}/rows/{row['id']}", json={"props": {"proll": 5}}).json()
    assert "proll" not in row["props"]

    detail = alice.get(t_url).json()
    related = detail["related"][str(projects["id"])]
    assert related["title"] == "Projects"
    assert {p["name"] for p in related["properties"]} >= {"Name", "Budget"}
    assert related["rows"] == {
        str(site["id"]): {"title": "Site", "icon": None, "props": {"pbud": 1200}},
        str(app["id"]): {"title": "App", "icon": None, "props": {"pbud": 300}},
    }
    # The page of the row knows the same.
    context = alice.get(f"/api/pages/{row['id']}").json()["row"]
    assert set(context["related"][str(projects["id"])]["rows"]) == {str(site["id"]), str(app["id"])}

    # A related row in the recycle bin is not shown (and comes back with the row).
    alice.delete(f"/api/pages/{app['id']}")
    rows = alice.get(t_url).json()["related"][str(projects["id"])]["rows"]
    assert set(rows) == {str(site["id"])}


def test_a_relation_needs_access_to_the_other_database(alice, bob):
    secret = make_database(alice, "Secret")
    secret_row = alice.post(f"/api/databases/{secret['id']}/rows", json={"title": "X"}).json()
    mine = make_database(bob, "Mine")
    url = f"/api/databases/{mine['id']}"
    refused = bob.patch(url, json={"properties": [*mine["properties"], relation_to(secret)]})
    assert refused.status_code == 422
    missing = {"id": "prel", "name": "Projects", "type": "relation", "database_id": 424242}
    assert bob.patch(url, json={"properties": [*mine["properties"], missing]}).status_code == 422

    # Shared tables: the relation is there, but what it links stays hidden
    # from somebody who cannot open the other database.
    tasks = make_database(alice, "Tasks")
    t_url = f"/api/databases/{tasks['id']}"
    alice.patch(t_url, json={"properties": [*tasks["properties"], relation_to(secret)]})
    row = alice.post(f"{t_url}/rows", json={"title": "T", "props": {"prel": [secret_row["id"]]}})
    alice.put(f"/api/pages/{tasks['id']}/shares/{bob.user_id}", json={"role": "editor"})
    seen = bob.get(t_url).json()
    assert seen["related"] == {}
    # …and they cannot link rows of it either.
    changed = bob.patch(
        f"{t_url}/rows/{row.json()['id']}", json={"props": {"prel": [secret_row["id"]]}}
    ).json()
    assert "prel" not in changed["props"]


def test_pointing_a_relation_elsewhere_empties_it(alice):
    one, two = make_database(alice, "One"), make_database(alice, "Two")
    tasks = make_database(alice, "Tasks")
    t_url = f"/api/databases/{tasks['id']}"
    target = alice.post(f"/api/databases/{one['id']}/rows", json={"title": "A"}).json()
    alice.patch(t_url, json={"properties": [*tasks["properties"], relation_to(one)]})
    row = alice.post(f"{t_url}/rows", json={"title": "T", "props": {"prel": [target["id"]]}}).json()
    assert row["props"]["prel"] == [target["id"]]
    saved = alice.patch(t_url, json={"properties": [*tasks["properties"], relation_to(two)]}).json()
    assert saved["rows"][0]["props"] == {}
    # A rollup whose relation is gone points at nothing.
    orphan = {"id": "proll", "name": "R", "type": "rollup", "relation": "pgone", "target": "x"}
    saved = alice.patch(t_url, json={"properties": [*tasks["properties"], orphan]}).json()
    assert prop(saved, "R")["relation"] is None and prop(saved, "R")["aggregate"] == "show"


# -- views ---------------------------------------------------------------------------------


def test_gallery_feed_and_form_views_are_kept_with_their_settings(alice):
    database = make_database(alice)
    url = f"/api/databases/{database['id']}"
    status = prop(database, "Status")
    views = [
        *database["views"],
        {"id": "vgal", "type": "gallery", "preview": "nonsense", "size": "large"},
        {"id": "vfeed", "type": "feed", "name": "News"},
        {"id": "vform", "type": "form"},
        {"id": "vmap", "type": "map"},
    ]
    saved = alice.patch(url, json={"views": views}).json()
    by_id = {view["id"]: view for view in saved["views"]}
    assert "vmap" not in by_id
    assert by_id["vgal"]["name"] == "Gallery" and by_id["vgal"]["preview"] == "cover"
    assert by_id["vgal"]["size"] == "large"
    assert by_id["vfeed"]["name"] == "News"
    # A new form asks for everything; the name must be given.
    questions = by_id["vform"]["form"]["questions"]
    assert [q["property"] for q in questions] == [p["id"] for p in database["properties"]]
    assert questions[0] == {"property": "title", "required": True, "description": ""}

    # Conditional colours: unknown properties, operators and colours are dropped.
    rules = [
        {
            "property": status["id"],
            "op": "is",
            "value": status["options"][2]["id"],
            "color": "green",
        },
        {"property": "title", "op": "contains", "value": "!", "color": "red", "scope": "cell"},
        {"property": "nope", "op": "is", "value": "x", "color": "red"},
        {"property": "title", "op": "explodes", "value": "x", "color": "red"},
        {"property": "title", "op": "contains", "value": "x", "color": "ultraviolet"},
    ]
    views = [{**saved["views"][0], "colors": rules}, *saved["views"][1:]]
    saved = alice.patch(url, json={"views": views}).json()
    assert saved["views"][0]["colors"] == [
        {
            "property": status["id"],
            "op": "is",
            "value": status["options"][2]["id"],
            "color": "green",
            "scope": "row",
        },
        {"property": "title", "op": "contains", "value": "!", "color": "red", "scope": "cell"},
    ]


def test_rows_carry_what_gallery_and_feed_show(alice):
    database = make_database(alice)
    url = f"/api/databases/{database['id']}"
    row = alice.post(f"{url}/rows", json={"title": "Trip"}).json()
    assert row["cover"] is None and row["created_by"] == alice.user_id
    upload = alice.upload(row["id"]).json()
    alice.patch(f"/api/pages/{row['id']}", json={"cover_attachment_id": upload["id"]})
    alice.save({"id": row["id"], "revision": 1}, "We left early in the morning.")
    listed = alice.get(url).json()["rows"][0]
    assert listed["cover"] == upload["id"]
    assert alice.get(f"{url}/excerpts").json() == {
        "excerpts": {str(row["id"]): "We left early in the morning."}
    }


def test_a_form_adds_rows_for_people_who_can_only_view(alice, bob):
    database = make_database(alice)
    url = f"/api/databases/{database['id']}"
    status = prop(database, "Status")
    date = prop(database, "Date")
    form = {
        "id": "vform",
        "type": "form",
        "form": {
            "title": "  Sign   up ",
            "description": "One answer each.",
            "questions": [
                {"property": "title", "required": True},
                {"property": status["id"], "required": True, "description": "How far are you?"},
                {"property": "unknown"},
                {"property": status["id"]},
            ],
        },
    }
    saved = alice.patch(url, json={"views": [*database["views"], form]}).json()
    kept = saved["views"][-1]["form"]
    assert kept["title"] == "Sign up"
    assert [q["property"] for q in kept["questions"]] == ["title", status["id"]]

    alice.put(f"/api/pages/{database['id']}/shares/{bob.user_id}", json={"role": "viewer"})
    # A viewer cannot add rows directly…
    assert bob.post(f"{url}/rows", json={"title": "x"}).status_code == 403
    # …but can answer the form; what it requires must be there.
    answer = f"{url}/forms/vform"
    missing = bob.post(answer, json={"title": "Bob"})
    assert missing.status_code == 422 and "Status" in missing.json()["error"]["message"]
    assert (
        bob.post(answer, json={"values": {status["id"]: status["options"][0]["id"]}}).status_code
        == 422
    )
    done = bob.post(
        answer,
        json={
            "title": "Bob",
            "values": {status["id"]: status["options"][1]["id"], date["id"]: "2026-12-24"},
        },
    )
    assert done.status_code == 201
    rows = alice.get(url).json()["rows"]
    assert [row["title"] for row in rows] == ["Bob"]
    # Only what the form asks is taken: the date was not one of its questions.
    assert rows[0]["props"] == {status["id"]: status["options"][1]["id"]}
    assert rows[0]["created_by"] == bob.user_id

    assert bob.post(f"{url}/forms/nothere", json={"title": "x"}).status_code == 404
    # Without access to the database there is no form.
    alice.delete(f"/api/pages/{database['id']}/shares/{bob.user_id}")
    assert bob.post(answer, json={"title": "x"}).status_code == 404


def test_the_sign_in_page_speaks_the_language_last_used_in_the_browser(alice, anon):
    assert alice.patch("/api/account/prefs", json={"language": "bg"}).status_code == 200
    assert '<html lang="bg">' in alice.get("/").text
    assert alice.http.cookies.get("kamispace_lang") == "bg"
    assert alice.post("/api/auth/logout").status_code in (200, 204)
    assert '<html lang="bg">' in alice.get("/login").text
    # A browser that was never used here gets English; a made-up value is ignored.
    assert '<html lang="en">' in anon.get("/login").text
    anon.http.cookies.set("kamispace_lang", "xx")
    assert '<html lang="en">' in anon.get("/login").text
