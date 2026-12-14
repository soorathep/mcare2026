#!/usr/bin/env python3
"""Build index.html from src/template.html + data/program.json + src/qrcode.js.

  python3 tools/build.py           build index.html
  python3 tools/build.py --serve   build, then preview at http://localhost:8000
"""
import json, os, sys, http.server, socketserver, webbrowser, functools

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
p = lambda *a: os.path.join(ROOT, *a)

def build():
    data = json.load(open(p("data", "program.json"), encoding="utf-8"))   # fails loudly on bad JSON
    for k in ("meta", "rooms", "sessions", "talks", "posterSessions", "posters"):
        if k not in data: sys.exit(f"program.json is missing '{k}'")
    rooms = {r["id"] for r in data["rooms"]}
    sess = {s["id"] for s in data["sessions"]}
    bad = [s["id"] for s in data["sessions"] if s["room"] not in rooms] + \
          [t["id"] for t in data["talks"] if t["session"] not in sess]
    if bad: sys.exit("Unknown room/session references: " + ", ".join(bad[:10]))
    if os.path.exists(p("data", "info.json")):
        data["info"] = json.load(open(p("data", "info.json"), encoding="utf-8"))
    if os.path.exists(p("data", "cloak.json")) and os.path.exists(p("data", "staff.json")):
        cl = json.load(open(p("data", "cloak.json"), encoding="utf-8"))
        data["lost"] = {"endpoint": json.load(open(p("data", "staff.json"), encoding="utf-8"))["endpoint"], "cats": cl.get("lostCats", [])}
    if os.path.exists(p("data", "survey.json")):
        data["meta"]["surveyFrom"] = json.load(open(p("data", "survey.json"), encoding="utf-8")).get("showInAppFrom")
    tpl = open(p("src", "template.html"), encoding="utf-8").read()
    js = json.dumps(data, ensure_ascii=False, separators=(",", ":")).replace("</", "<\\/")
    out = tpl.replace("/*DATA*/", js).replace("/*QR*/", open(p("src", "qrcode.js"), encoding="utf-8").read())
    open(p("index.html"), "w", encoding="utf-8").write(out)
    build_tasks()
    build_survey()
    build_judging(data)
    build_staff()
    build_roster()
    build_cloak()
    print(f"Built index.html ({len(out)//1024} KB): {len(data['sessions'])} sessions, "
          f"{len(data['talks'])} talks, {len(data['posters'])} posters")

def build_tasks():
    path = p("data", "tasks.json")
    if not os.path.exists(path): return
    tasks = json.load(open(path, encoding="utf-8"))
    ids = [t["id"] for t in tasks["tasks"]]
    if len(ids) != len(set(ids)): sys.exit("tasks.json has duplicate task ids")
    for t in tasks["tasks"]:
        if t["status"] not in ("todo", "doing", "done", "blocked"): sys.exit(f"Task {t['id']}: bad status {t['status']}")
        if t["category"] not in tasks["categories"]: sys.exit(f"Task {t['id']}: unknown category {t['category']}")
    tpl = open(p("src", "tasks_template.html"), encoding="utf-8").read()
    js = json.dumps(tasks, ensure_ascii=False, separators=(",", ":")).replace("</", "<\\/")
    open(p("tasks.html"), "w", encoding="utf-8").write(tpl.replace("/*TASKS*/", js))
    n = {k: sum(t["status"] == k for t in tasks["tasks"]) for k in ("todo", "doing", "done", "blocked")}
    print(f"Built tasks.html: {len(ids)} tasks ({n['todo']} to do, {n['doing']} in progress, {n['done']} done, {n['blocked']} blocked)")

def build_survey():
    path = p("data", "survey.json")
    if not os.path.exists(path): return
    sv = json.load(open(path, encoding="utf-8"))
    ids = [q["id"] for sec in sv["sections"] for q in sec["questions"]]
    if len(ids) != len(set(ids)): sys.exit("survey.json has duplicate question ids")
    js = json.dumps(sv, ensure_ascii=False, separators=(",", ":")).replace("</", "<\\/")
    qr = open(p("src", "qrcode.js"), encoding="utf-8").read()
    for src, out in (("survey_template.html", "survey.html"), ("results_template.html", "results.html"), ("claim_template.html", "claim.html")):
        tpl = open(p("src", src), encoding="utf-8").read()
        open(p(out), "w", encoding="utf-8").write(tpl.replace("/*SURVEY*/", js).replace("/*QR*/", qr))
    sync_worker_questions(sv)
    print(f"Built survey.html, results.html and claim.html: {len(ids)} questions, endpoint {'set' if sv.get('endpoint') else 'NOT SET (preview only)'}")

def sync_worker_questions(sv):
    """Write the survey questions into worker/worker.js so the Worker validates the same questions."""
    path = p("worker", "worker.js")
    if not os.path.exists(path): return
    main, org = {}, {}
    for sec in sv["sections"]:
        for q in sec["questions"]:
            d = {"type": q["type"]}
            if q.get("options"): d["options"] = q["options"]
            if q.get("max"): d["max"] = q["max"]
            if q.get("required"): d["required"] = True
            if q.get("na") is False: d["na"] = False
            (org if sec.get("separate") else main)[q["id"]] = d
    block = ("// BEGIN QUESTIONS (generated from data/survey.json by tools/build.py; do not edit by hand)\n"
             f"const QUESTIONS = {json.dumps(main, ensure_ascii=False)};\n"
             f"const ORGANIZER = {json.dumps(org, ensure_ascii=False)};\n"
             f"const GIFTS = {json.dumps({k: sv.get('gift', {}).get(k) for k in ('total', 'pool')})};\n// END QUESTIONS\n")
    w = open(path, encoding="utf-8").read()
    import re
    w2 = re.sub(r"// BEGIN QUESTIONS.*?// END QUESTIONS\n", lambda m: block, w, flags=re.S)
    if w2 != w:
        open(path, "w", encoding="utf-8").write(w2)
        print("Updated worker/worker.js questions: paste the new Worker code into Cloudflare")

def build_judging(program):
    path = p("data", "judging.json")
    if not os.path.exists(path): return
    cfg = json.load(open(path, encoding="utf-8"))
    ids = [c["id"] for c in cfg["criteria"]]
    import re
    if len(ids) != len(set(ids)) or not all(re.fullmatch(r"[a-z_]{1,24}", i) for i in ids):
        sys.exit("judging.json: criterion ids must be unique, lowercase letters or _ only")
    endpoint = json.load(open(p("data", "survey.json"), encoding="utf-8")).get("endpoint", "") if os.path.exists(p("data", "survey.json")) else ""
    import datetime
    sessions = [dict(s, dayLabel=datetime.date.fromisoformat(s["day"]).strftime("%a %d %b")) for s in program["posterSessions"]]
    payload = {"config": cfg, "endpoint": endpoint, "panelsPerRow": program["meta"].get("panelsPerRow", 9), "posterSessions": sessions,
               "posters": [{k: x[k] for k in ("board", "session", "title", "presenter", "affil", "symposium")} for x in program["posters"]]}
    js = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).replace("</", "<\\/")
    for src, out in (("judge_template.html", "judge.html"), ("poster_results_template.html", "poster-results.html")):
        tpl = open(p("src", src), encoding="utf-8").read()
        open(p(out), "w", encoding="utf-8").write(tpl.replace("/*JUDGING*/", js))
    print(f"Built judge.html and poster-results.html: {len(ids)} criteria, {len(payload['posters'])} posters")

def build_staff():
    path = p("data", "staff.json")
    if not os.path.exists(path): return
    st = json.load(open(path, encoding="utf-8"))
    import re
    for k in ("meetDays", "meetTimes", "eventDays", "eventTimes", "roles"):
        ids = [x[0] for x in st[k]]
        if len(ids) != len(set(ids)) or not all(re.fullmatch(r"[a-z0-9]{1,8}", i) for i in ids):
            sys.exit(f"staff.json: ids in {k} must be unique, lowercase letters or digits")
    js = json.dumps(st, ensure_ascii=False, separators=(",", ":")).replace("</", "<\\/")
    for src, out in (("staff_template.html", "staff.html"), ("staff_admin_template.html", "staff-admin.html"), ("shirt_template.html", "shirt.html"), ("shirt_desk_template.html", "shirt-desk.html")):
        tpl = open(p("src", src), encoding="utf-8").read()
        open(p(out), "w", encoding="utf-8").write(tpl.replace("/*STAFF*/", js))
    print("Built staff.html, staff-admin.html, shirt.html and shirt-desk.html")

def build_cloak():
    path = p("data", "cloak.json")
    if not os.path.exists(path) or not os.path.exists(p("src", "cloak_template.html")): return
    cfg = json.load(open(path, encoding="utf-8"))
    st = json.load(open(p("data", "staff.json"), encoding="utf-8"))
    prog = json.load(open(p("data", "program.json"), encoding="utf-8"))
    seen, names = set(), []
    for n, a in [(t["speaker"], t.get("affil", "")) for t in prog["talks"]] + [(x.get("presenter", ""), x.get("affil", "")) for x in prog["posters"]]:
        if n and n not in seen:
            seen.add(n); names.append([n, a])
    cfg.update({"endpoint": st["endpoint"], "names": sorted(names, key=lambda x: x[0].lower())})
    js = json.dumps(cfg, ensure_ascii=False, separators=(",", ":")).replace("</", "<\\/")
    tpl = open(p("src", "cloak_template.html"), encoding="utf-8").read()
    open(p("cloak.html"), "w", encoding="utf-8").write(tpl.replace("/*CLOAK*/", js))
    print(f"Built cloak.html: {sum(z['count'] for z in cfg['zones'])} slots, {len(names)} names")

def build_roster():
    path = p("data", "roster.json")
    if not os.path.exists(path): return
    ro = json.load(open(path, encoding="utf-8"))
    st = json.load(open(p("data", "staff.json"), encoding="utf-8"))
    prog = json.load(open(p("data", "program.json"), encoding="utf-8"))
    floor = lambda f: "ชั้น %s / Level %s" % (f.split()[-1], f.split()[-1]) if f else ""
    rooms = [{"id": "r_" + r["id"], "label": r["name"], "where": floor(r.get("floor", "")), "room": True, "role": "room", "duties": ro.get("roomDuties", [])} for r in prog["rooms"]]
    stations = rooms + ro["stations"]
    ids = [s["id"] for s in stations]
    if len(ids) != len(set(ids)): sys.exit("roster.json: station ids must be unique")
    slots = {s["id"] for s in ro["slots"]}
    needs = {}
    for s in ro["slots"]:
        day, half = s["id"].split("_")
        date = "2026-12-" + day[1:]
        used = sorted({x["room"] for x in prog["sessions"] if x["day"] == date and half != "ev" and (x["start"] < "12:30") == (half == "am")})
        n = {"r_" + r: ro.get("roomNeed", 2) for r in used}
        for k, v in ro.get("needs", {}).get(s["id"], {}).items():
            if k not in ids: sys.exit(f"roster.json: unknown station {k} in needs.{s['id']}")
            n[k] = v
        needs[s["id"]] = {k: n[k] for k in ids if n.get(k)}
    for k in ro.get("needs", {}):
        if k not in slots: sys.exit(f"roster.json: unknown slot {k} in needs")
    payload = {k: ro[k] for k in ("title", "deadline", "deadlineLabel", "deadlineLabelEn", "center", "excludeNames", "slots", "photoLinks", "photoNote", "common") if k in ro}
    payload.update({"endpoint": st["endpoint"], "stations": stations, "needs": needs, "roles": st["roles"]})
    js = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).replace("</", "<\\/")
    for src, out in (("roster_template.html", "roster.html"), ("crew_template.html", "crew.html"), ("board_template.html", "board.html")):
        if not os.path.exists(p("src", src)): continue
        tpl = open(p("src", src), encoding="utf-8").read()
        open(p(out), "w", encoding="utf-8").write(tpl.replace("/*ROSTER*/", js))
    total = sum(sum(v.values()) for v in needs.values())
    print(f"Built roster.html, crew.html and board.html: {len(ro['slots'])} slots, {len(stations)} stations, {total} places")

def serve(port=8000):
    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=ROOT)
    socketserver.TCPServer.allow_reuse_address = True
    with socketserver.TCPServer(("", port), handler) as httpd:
        url = f"http://localhost:{port}/"
        print(f"Preview: {url}   (Ctrl+C to stop)")
        webbrowser.open(url)
        try: httpd.serve_forever()
        except KeyboardInterrupt: print("\nStopped.")

if __name__ == "__main__":
    build()
    if "--serve" in sys.argv: serve()
