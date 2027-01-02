"""End-to-end Playwright Chromium verification for Web Go (KataGo-only, 19x19 default).

Serves repo root over local HTTP (zero backend), runs real browser games against:
  1. Default 19x19 Human vs KataGo b10c128 (gobanlens schema, HF fetch + ORT Web)
  2. 19x19 KataGo b10c128 vs KataGo b12c192 Super-Brain (AI vs AI, Pause, Step, Undo, SGF)
  3. 19x19 Human vs KataGo b28c512nbt uint8 (kaya 6-head schema, real 71.7 MB HF fetch)
  4. Game Over WIN/LOSS card (Resign + scored 9x9 double-pass) & 390px mobile overflow check

Captures desktop dark, desktop light, b28, gameover, and mobile screenshots to SCRATCH_DIR.
"""

from __future__ import annotations

import functools
import http.server
import os
import socketserver
import sys
import threading
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
SCRATCH_DIR = Path(
    os.environ.get(
        "SCREENSHOT_DIR",
        "/home/antigravity/.gemini/jetski/brain/v1/default/jetski_remote_agents_3p_devbox/c48af35f-10fa-40ea-86d5-f37dadf062a1/scratch",
    )
)


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, format, *args):
        pass


def start_server():
    handler = functools.partial(QuietHandler, directory=str(ROOT))
    httpd = socketserver.TCPServer(("127.0.0.1", 0), handler)
    port = httpd.server_address[1]
    t = threading.Thread(target=httpd.serve_forever, daemon=True)
    t.start()
    return httpd, port


def wait_for_move_count(page, target_count: int, timeout_s: float = 120.0):
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        cnt = page.locator("#move-history-grid .hist-chip").count()
        if cnt >= target_count:
            return cnt
        err_vis = page.locator("#banner-error.visible").count()
        if err_vis > 0:
            raise AssertionError(
                f"Error banner shown while waiting for move {target_count}: "
                f"{page.locator('#banner-error-text').inner_text()}"
            )
        time.sleep(0.25)
    raise TimeoutError(
        f"Timed out after {timeout_s}s waiting for {target_count} moves "
        f"(got {page.locator('#move-history-grid .hist-chip').count()}; "
        f"status='{page.locator('#turn-primary-text').inner_text()} | "
        f"{page.locator('#turn-secondary').inner_text()}')"
    )


def wait_for_human_turn(page, expected_intersections: int, timeout_s: float = 180.0):
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        err_vis = page.locator("#banner-error.visible").count()
        if err_vis > 0:
            raise AssertionError(
                f"Error banner shown while waiting for Human turn: "
                f"{page.locator('#banner-error-text').inner_text()}"
            )
        n_pts = page.locator("#goban-container svg [data-coord]").count()
        sec = page.locator("#turn-secondary").inner_text()
        if n_pts == expected_intersections and "Your turn" in sec:
            return
        time.sleep(0.3)
    raise TimeoutError(
        f"Timed out after {timeout_s}s waiting for Human turn "
        f"(pts={page.locator('#goban-container svg [data-coord]').count()}, "
        f"status='{page.locator('#turn-primary-text').inner_text()} | "
        f"{page.locator('#turn-secondary').inner_text()}')"
    )


def get_moves(page) -> list[str]:
    return [t.strip() for t in page.locator("#move-history-grid .hist-chip").all_inner_texts()]


def set_theme(page, mode: str):
    is_light = page.evaluate("() => document.documentElement.classList.contains('light')")
    if (mode == "light" and not is_light) or (mode == "dark" and is_light):
        page.locator("#btn-theme").click()
        time.sleep(0.25)


def main():
    SCRATCH_DIR.mkdir(parents=True, exist_ok=True)
    httpd, port = start_server()
    base_url = f"http://127.0.0.1:{port}"
    console_errors: list[str] = []
    page_errors: list[str] = []

    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            context = browser.new_context(viewport={"width": 1440, "height": 980})
            page = context.new_page()

            page.on(
                "console",
                lambda msg: console_errors.append(f"[{msg.type}] {msg.text}")
                if msg.type == "error"
                else None,
            )
            page.on("pageerror", lambda err: page_errors.append(str(err)))

            # 1. Default 19x19 Human vs KataGo b10c128
            print(f"[1/4] Opening {base_url}/ — verifying default 19x19 Human vs KataGo b10c128 ...")
            page.goto(f"{base_url}/", wait_until="domcontentloaded")
            page.wait_for_selector("#goban-container svg [data-coord='Q16']", timeout=20000)
            page.wait_for_selector("#goban-container svg [data-coord='T19']", timeout=5000)

            assert page.locator("#size-19.active").count() == 1, "19x19 should be active by default"
            assert page.locator("#komi-input").input_value() == "7.5", "Default komi should be 7.5"
            assert page.locator("#select-black").input_value() == "human"
            assert page.locator("#select-white").input_value() == "katago-b10c128"

            white_options = page.evaluate(
                "() => Array.from(document.querySelectorAll('#select-white option')).map(o => o.value)"
            )
            print(f"  Player options: {white_options}")
            assert white_options == [
                "human",
                "katago-b10c128",
                "katago-b12c192",
                "katago-b28c512nbt",
                "mini-azgo-11x11-small",
                "katago-custom",
            ], f"Unexpected player list: {white_options}"
            azgo_disabled_19 = page.evaluate(
                "() => document.querySelector(\"#select-white option[value='mini-azgo-11x11-small']\").disabled"
            )
            assert azgo_disabled_19 is True, "mini-azgo-11x11-small must be disabled on 19x19"

            wait_for_human_turn(page, 361, timeout_s=150)
            page.locator("#goban-container svg [data-coord='Q16']").click()
            wait_for_move_count(page, 2, timeout_s=150)
            moves_b10 = get_moves(page)
            wr_b10 = page.locator("#wr-black").inner_text()
            lead_b10 = page.locator("#wr-lead").inner_text()
            backend_b10 = page.locator("#backend-badge").inner_text()
            top_rows = page.locator("#top-moves-body tr").count()
            print(f"  b10c128 19x19: moves={moves_b10}, wr={wr_b10}, lead={lead_b10}, backend={backend_b10}, top={top_rows}")
            assert "Q16" in moves_b10[0]
            assert "pass" not in moves_b10[1].lower()
            assert "A1" not in moves_b10[1] and "T19" not in moves_b10[1]
            assert wr_b10 != "B —" and lead_b10 != "—" and top_rows >= 1

            set_theme(page, "dark")
            page.locator("#chk-ownership").check()
            time.sleep(0.3)
            page.screenshot(path=str(SCRATCH_DIR / "webgo_19x19_dark.png"), full_page=True)

            set_theme(page, "light")
            page.screenshot(path=str(SCRATCH_DIR / "webgo_19x19_light.png"), full_page=True)

            # 1b. 19x19 Human (Black) vs KataGo b10c128 (White) 4-stone handicap (applied LIVE without #btn-start)
            print("[1b/5] Testing live Handicap, Komi, Board Size, and Player switches without clicking Start ...")
            set_theme(page, "dark")
            h_opts_19 = page.evaluate(
                "() => Array.from(document.querySelectorAll('#handicap-select option')).map(o => o.value)"
            )
            assert page.locator("#handicap-select").is_enabled(), "#handicap-select must be enabled for Human vs AI"
            assert h_opts_19 == ["0", "2", "3", "4", "5", "6", "7", "8", "9"], f"Unexpected 19x19 handicap opts: {h_opts_19}"
            page.locator("#cfg-w-sims").select_option("4")
            page.locator("#handicap-select").select_option("4")
            assert page.locator("#komi-input").input_value() == "0.5", "Handicap should auto-adjust komi 7.5 -> 0.5"
            assert page.locator("#handicap-hint").is_visible(), "#handicap-hint should be visible for H4"

            # Must apply immediately WITHOUT clicking #btn-start
            wait_for_move_count(page, 1, timeout_s=150)
            wait_for_human_turn(page, 361, timeout_s=150)
            b_stones = page.locator("#goban-container svg .layer-stones circle[fill='url(#stone-black-grad)']").count()
            w_stones = page.locator("#goban-container svg .layer-stones circle[fill='url(#stone-white-grad)']").count()
            moves_h4 = get_moves(page)
            print(f"  H4 live opening: B_stones={b_stones}, W_stones={w_stones}, moves={moves_h4}")
            assert b_stones == 4 and w_stones == 1, f"Expected 4B + 1W after AI White move 1, got {b_stones}B + {w_stones}W"
            assert "○" in moves_h4[0] and "pass" not in moves_h4[0].lower()
            for h_coord in ("D4", "Q16", "Q4", "D16"):
                assert f"○ {h_coord}" not in moves_h4[0], f"White move 1 collided with handicap stone {h_coord}: {moves_h4[0]}"

            page.locator("#goban-container svg [data-coord='K10']").click()
            wait_for_move_count(page, 3, timeout_s=150)
            wait_for_human_turn(page, 361, timeout_s=60)
            moves_h4_m3 = get_moves(page)
            print(f"  H4 after Human K10 + White reply: moves={moves_h4_m3}")
            assert "K10" in moves_h4_m3[1] and "●" in moves_h4_m3[1]
            assert "○" in moves_h4_m3[2] and "pass" not in moves_h4_m3[2].lower()
            page.screenshot(path=str(SCRATCH_DIR / "webgo_handicap_19x19_dark.png"), full_page=True)

            page.locator("#btn-undo").click()
            time.sleep(0.35)
            wait_for_human_turn(page, 361, timeout_s=30)
            assert page.locator("#move-history-grid .hist-chip").count() == 1, "Undo should pop back to move 1 in H4 H-vs-A"

            # Live Komi edit without clicking Start
            page.locator("#komi-input").fill("1.5")
            page.locator("#komi-input").dispatch_event("change")
            with page.expect_download() as dl_k:
                page.locator("#btn-export-sgf").click()
            sgf_k = Path(dl_k.value.path()).read_text()
            assert "KM[1.5]" in sgf_k, f"Expected live komi update KM[1.5] in SGF: {sgf_k[:200]}"
            page.locator("#komi-input").fill("0.5")
            page.locator("#komi-input").dispatch_event("change")

            with page.expect_download() as dl_h4:
                page.locator("#btn-export-sgf").click()
            sgf_h4 = Path(dl_h4.value.path()).read_text()
            assert "HA[4]" in sgf_h4 and "AB[dp][pd][pp][dd]" in sgf_h4 and "KM[0.5]" in sgf_h4 and ";W[" in sgf_h4, (
                f"Unexpected H4 SGF: {sgf_h4[:240]}"
            )
            print(f"  H4 SGF OK: len={len(sgf_h4)}")

            # Verify live 9-stone handicap, board-size clamping (9 -> 5 on 9x9), clear to 0, & live komi restore
            page.locator("#handicap-select").select_option("9")
            page.wait_for_function(
                "() => document.querySelectorAll(\"#goban-container svg .layer-stones circle[fill='url(#stone-black-grad)']\").length === 9",
                timeout=10000,
            )
            page.locator("#size-9").click()
            page.wait_for_selector("#goban-container svg [data-coord='J9']", timeout=5000)
            assert page.locator("#goban-container svg [data-coord]").count() == 81, (
                "Clicking #size-9 should immediately resize the board to 9x9 without clicking Start"
            )
            h_opts_9 = page.evaluate(
                "() => Array.from(document.querySelectorAll('#handicap-select option')).map(o => o.value)"
            )
            assert h_opts_9 == ["0", "2", "3", "4", "5"], f"Unexpected 9x9 handicap opts: {h_opts_9}"
            assert page.locator("#handicap-select").input_value() == "5", "Expected 9 -> 5 clamp on 9x9"
            page.wait_for_function(
                "() => document.querySelectorAll(\"#goban-container svg .layer-stones circle[fill='url(#stone-black-grad)']\").length === 5",
                timeout=10000,
            )
            page.locator("#size-19").click()
            page.wait_for_selector("#goban-container svg [data-coord='T19']", timeout=5000)
            assert page.locator("#goban-container svg [data-coord]").count() == 361, (
                "Clicking #size-19 should immediately resize the board to 19x19 without clicking Start"
            )
            page.locator("#handicap-select").select_option("0")
            assert page.locator("#komi-input").input_value() == "7.5", "Resetting handicap to 0 should restore komi 0.5 -> 7.5"
            page.wait_for_function(
                "() => document.querySelectorAll(\"#goban-container svg .layer-stones circle[fill='url(#stone-black-grad)']\").length === 0",
                timeout=10000,
            )

            # Verify live player switch (White KataGo -> Human) without clicking Start
            wait_for_human_turn(page, 361, timeout_s=30)
            page.locator("#select-white").select_option("human")
            time.sleep(0.2)
            assert page.locator("#handicap-select").is_disabled(), "#handicap-select must disable for Human vs Human"
            page.locator("#goban-container svg [data-coord='Q16']").click()
            wait_for_move_count(page, 1, timeout_s=10)
            wait_for_human_turn(page, 361, timeout_s=10)
            page.locator("#goban-container svg [data-coord='D4']").click()
            wait_for_move_count(page, 2, timeout_s=10)
            print(f"  Live White->Human switch OK: moves={get_moves(page)}")

            # 2. 19x19 KataGo b10c128 vs Super-Brain b12c192 (AI vs AI + Pause/Step/Undo/SGF)
            print("[2/5] Testing 19x19 b10c128 vs Super-Brain b12c192 + Pause/Step/Undo/SGF ...")
            set_theme(page, "dark")
            page.locator("#select-black").select_option("katago-b10c128")
            page.locator("#cfg-b-sims").select_option("1")
            page.locator("#select-white").select_option("katago-b12c192")
            page.locator("#cfg-w-sims").select_option("1")
            assert page.locator("#handicap-select").is_disabled(), "#handicap-select must be disabled for AI vs AI"
            page.locator("#btn-start").click()
            wait_for_move_count(page, 2, timeout_s=150)
            page.locator("#btn-pause-resume").click()
            time.sleep(0.5)
            # Wait briefly if a move finished right as we clicked Pause
            cnt_paused = page.locator("#move-history-grid .hist-chip").count()
            assert page.locator("#btn-pause-resume").inner_text().strip() == "Resume"
            page.locator("#btn-step").click()
            wait_for_move_count(page, cnt_paused + 1, timeout_s=90)
            cnt_after_step = page.locator("#move-history-grid .hist-chip").count()
            page.locator("#btn-undo").click()
            time.sleep(0.3)
            cnt_after_undo = page.locator("#move-history-grid .hist-chip").count()
            assert cnt_after_undo == cnt_after_step - 1, (
                f"Expected undo {cnt_after_step} -> {cnt_after_step - 1}, got {cnt_after_undo}"
            )
            with page.expect_download() as dl_info:
                page.locator("#btn-export-sgf").click()
            sgf_text = Path(dl_info.value.path()).read_text()
            assert sgf_text.startswith("(;GM[1]FF[4]") and "SZ[19]" in sgf_text and "AP[web-go:katago]" in sgf_text
            print(f"  Super-Brain AI-vs-AI OK: moves={get_moves(page)}, sgf_len={len(sgf_text)}")

            # 3. 19x19 Flagship KataGo b28c512nbt uint8 (kaya 6-head schema)
            print("[3/4] Testing 19x19 Human vs KataGo b28c512nbt uint8 (kaya schema, 71.7 MB HF fetch) ...")
            page.locator("#select-black").select_option("human")
            page.locator("#select-white").select_option("katago-b28c512nbt")
            page.locator("#cfg-w-precision").select_option("uint8")
            page.locator("#cfg-w-sims").select_option("1")
            page.locator("#btn-start").click()
            wait_for_human_turn(page, 361, timeout_s=240)
            page.locator("#goban-container svg [data-coord='D4']").click()
            wait_for_move_count(page, 2, timeout_s=180)
            moves_b28 = get_moves(page)
            wr_b28 = page.locator("#wr-black").inner_text()
            lead_b28 = page.locator("#wr-lead").inner_text()
            backend_b28 = page.locator("#backend-badge").inner_text()
            print(f"  b28c512nbt 19x19: moves={moves_b28}, wr={wr_b28}, lead={lead_b28}, backend={backend_b28}")
            assert "D4" in moves_b28[0]
            assert "pass" not in moves_b28[1].lower()
            assert "A1" not in moves_b28[1] and "T19" not in moves_b28[1]
            assert wr_b28 != "B —" and lead_b28 != "—"

            page.locator("#chk-ownership").check()
            time.sleep(0.3)
            page.screenshot(path=str(SCRATCH_DIR / "webgo_b28_19x19_dark.png"), full_page=True)

            # 4. Game Over WIN/LOSS card (Resign + 9x9 double-pass scoring)
            print("[4/5] Testing Resign & Double-Pass Interactive Scoring Card ...")
            page.locator("#btn-resign").click()
            page.wait_for_selector("#banner-gameover.visible", timeout=5000)
            r_head = page.locator("#go-headline").inner_text()
            r_b = page.locator("#go-black-badge").inner_text().strip()
            r_w = page.locator("#go-white-badge").inner_text().strip()
            slot_b = page.locator("#outcome-black").inner_text().strip()
            slot_w = page.locator("#outcome-white").inner_text().strip()
            print(f"  Resign card: headline={r_head!r}, badges=({r_b},{r_w}), slots=({slot_b},{slot_w})")
            assert r_head == "White Wins by Resignation" and r_b == "LOSS" and r_w == "WIN"
            assert slot_b == "LOSS" and slot_w == "WIN"

            # Double-pass on 9x9 Human vs Human -> enters Dead-Stone Scoring -> Accept Score
            page.locator("#size-9").click()
            page.locator("#select-black").select_option("human")
            page.locator("#select-white").select_option("human")
            page.locator("#btn-start").click()
            wait_for_human_turn(page, 81, timeout_s=20)
            page.locator("#goban-container svg [data-coord='E5']").click()
            wait_for_move_count(page, 1, timeout_s=10)
            page.locator("#goban-container svg [data-coord='D4']").click()
            wait_for_move_count(page, 2, timeout_s=10)
            page.locator("#btn-pass").click()
            wait_for_move_count(page, 3, timeout_s=10)
            page.locator("#btn-pass").click()
            page.wait_for_selector("#banner-scoring.visible", timeout=10000)
            page.wait_for_function(
                "() => !document.querySelector('#btn-accept-score')?.disabled",
                timeout=90000,
            )
            if page.locator("#btn-clear-dead").is_enabled():
                page.locator("#btn-clear-dead").click()
                time.sleep(0.2)
            page.locator("#btn-accept-score").click()
            page.wait_for_selector("#banner-gameover.visible", timeout=10000)
            s_head = page.locator("#go-headline").inner_text()
            s_b = page.locator("#go-black-badge").inner_text().strip()
            s_w = page.locator("#go-white-badge").inner_text().strip()
            print(f"  Scored 9x9 card: headline={s_head!r}, badges=({s_b},{s_w})")
            assert s_b == "LOSS" and s_w == "WIN" and "White Wins by 7.5 pts" in s_head

            # 5. Real KataGo dead-stone detection via Score Now on 9x9
            print("[5/5] Testing Score Now + Real KataGo Dead-Stone Detection + Group Toggle + Mobile ...")
            page.locator("#size-9").click()
            page.locator("#select-black").select_option("human")
            page.locator("#select-white").select_option("human")
            page.locator("#btn-start").click()
            wait_for_human_turn(page, 81, timeout_s=20)

            # Build a clear 9x9 position: Black encloses top-left (A9..C8) trapping dead White stone at A9,
            # while White encloses a small bottom-right corner (F1..J3).
            moves_seq = [
                "D9", "F1",
                "D8", "F2",
                "D7", "F3",
                "C7", "G3",
                "B7", "H3",
                "A7", "J3",
                "E5", "A9",  # White invades A9 inside Black's solid corner -> dead!
            ]
            for i, mv in enumerate(moves_seq, 1):
                page.locator(f"#goban-container svg [data-coord='{mv}']").click()
                wait_for_move_count(page, i, timeout_s=10)

            page.locator("#btn-score-now").click()
            page.wait_for_selector("#banner-scoring.visible", timeout=10000)
            page.wait_for_function(
                "() => !document.querySelector('#btn-accept-score')?.disabled",
                timeout=90000,
            )
            sc_summary = page.locator("#scoring-summary").inner_text()
            sc_black_dead = page.locator("#scoring-black-score").inner_text()
            sc_lead_dead = page.locator("#scoring-lead-code").inner_text()
            print(f"  Scoring auto-detect: summary={sc_summary!r}, B={sc_black_dead}, lead={sc_lead_dead}")
            assert "dead stone" in sc_summary.lower() and "no dead stones" not in sc_summary.lower(), (
                f"Expected KataGo to auto-detect dead stone A9, got: {sc_summary}"
            )
            page.screenshot(path=str(SCRATCH_DIR / "webgo_scoring_dark.png"), full_page=True)

            # Toggle A9 alive -> Black score should drop immediately; toggle dead again -> restored
            page.locator("#goban-container svg [data-coord='A9']").click()
            time.sleep(0.25)
            sc_black_alive = page.locator("#scoring-black-score").inner_text()
            print(f"  After toggling A9 alive: B={sc_black_alive} (was {sc_black_dead})")
            b_dead_val = float(sc_black_dead.split()[0])
            b_alive_val = float(sc_black_alive.split()[0])
            assert b_alive_val < b_dead_val, (
                f"Expected Black score to drop when A9 toggled alive ({b_dead_val} -> {b_alive_val})"
            )
            page.locator("#goban-container svg [data-coord='A9']").click()
            time.sleep(0.2)
            assert page.locator("#scoring-black-score").inner_text() == sc_black_dead

            page.locator("#btn-accept-score").click()
            page.wait_for_selector("#banner-gameover.visible", timeout=10000)
            go_head = page.locator("#go-headline").inner_text()
            go_sum = page.locator("#banner-gameover-text").inner_text()
            print(f"  Finalized dead-stone result: headline={go_head!r}, summary={go_sum!r}")
            assert "dead removed" in page.locator("#turn-secondary").inner_text() or "dead stone" in go_sum
            page.screenshot(path=str(SCRATCH_DIR / "webgo_gameover_dark.png"), full_page=True)

            # 5. Bundled Mini-AZGo 11x11 (b6c64) preset, multi-turn gameplay & ownership
            print("[5/5] Testing bundled Mini-AZGo 11x11 (b6c64) preset, multi-turn play, ?preset= URL & 11x11 mobile ...")
            page.locator("#preset-human-vs-azgo-11").click()
            wait_for_human_turn(page, 121, timeout_s=60)
            assert page.locator("#size-11.active").count() == 1, "11x11 should be active"
            assert page.locator("#goban-container svg [data-coord='L11']").count() == 1, "L11 should exist on 11x11"
            assert page.locator("#select-white").input_value() == "mini-azgo-11x11-small"
            assert page.locator("#komi-input").input_value() == "7.5"

            t0 = time.time()
            page.locator("#goban-container svg [data-coord='F6']").click()
            wait_for_move_count(page, 2, timeout_s=90)
            dt1 = time.time() - t0
            moves_azgo1 = get_moves(page)
            wr_azgo = page.locator("#wr-black").inner_text()
            lead_azgo = page.locator("#wr-lead").inner_text()
            backend_azgo = page.locator("#backend-badge").inner_text().strip()
            top_azgo = page.locator("#top-moves-body tr").count()
            print(
                f"  Mini-AZGo move 2 ({dt1:.2f}s): moves={moves_azgo1}, wr={wr_azgo}, "
                f"lead={lead_azgo}, backend={backend_azgo}, top={top_azgo}"
            )
            assert "F6" in moves_azgo1[0]
            assert "pass" not in moves_azgo1[1].lower()
            assert wr_azgo != "B —" and lead_azgo != "—" and backend_azgo != "" and top_azgo >= 1

            t1 = time.time()
            page.locator("#goban-container svg [data-coord='D4']").click()
            wait_for_move_count(page, 4, timeout_s=90)
            dt2 = time.time() - t1
            moves_azgo2 = get_moves(page)
            print(f"  Mini-AZGo move 4 ({dt2:.2f}s): moves={moves_azgo2}")
            assert "D4" in moves_azgo2[2]
            assert "pass" not in moves_azgo2[3].lower()

            page.locator("#chk-ownership").check()
            time.sleep(0.3)
            page.screenshot(path=str(SCRATCH_DIR / "webgo_11x11_azgo_dark.png"), full_page=True)

            # Mobile 390px viewport check on 11x11
            page.set_viewport_size({"width": 390, "height": 844})
            time.sleep(0.35)
            overflow_11 = page.evaluate(
                "() => document.documentElement.scrollWidth > window.innerWidth + 1"
            )
            page.screenshot(path=str(SCRATCH_DIR / "webgo_11x11_mobile_dark.png"), full_page=True)
            assert not overflow_11, "Horizontal overflow detected on 390px mobile viewport (11x11)!"

            # Restore desktop & verify ?preset=human-vs-azgo-11 query parameter
            page.set_viewport_size({"width": 1440, "height": 980})
            page.goto(f"{base_url}/?preset=human-vs-azgo-11", wait_until="domcontentloaded")
            wait_for_human_turn(page, 121, timeout_s=60)
            assert page.locator("#size-11.active").count() == 1, "?preset=human-vs-azgo-11 should activate 11x11"
            assert page.locator("#select-white").input_value() == "mini-azgo-11x11-small"

            # Mobile 390px viewport check on 19x19
            page.locator("#size-19").click()
            page.locator("#select-black").select_option("human")
            page.locator("#select-white").select_option("human")
            page.locator("#btn-start").click()
            wait_for_human_turn(page, 361, timeout_s=20)
            page.locator("#goban-container svg [data-coord='Q16']").click()
            wait_for_move_count(page, 1, timeout_s=10)
            page.set_viewport_size({"width": 390, "height": 844})
            time.sleep(0.35)
            overflow = page.evaluate(
                "() => document.documentElement.scrollWidth > window.innerWidth + 1"
            )
            page.screenshot(path=str(SCRATCH_DIR / "webgo_mobile_dark.png"), full_page=True)
            assert not overflow, "Horizontal overflow detected on 390px mobile viewport!"

            browser.close()
    finally:
        httpd.shutdown()

    if page_errors:
        print("PAGE ERRORS:", *page_errors, sep="\n  ")
        sys.exit(1)
    if console_errors:
        print("CONSOLE ERRORS:", *console_errors, sep="\n  ")
        sys.exit(1)

    print("ALL WEB GO PLAYWRIGHT E2E CHECKS PASSED WITH ZERO ERRORS!")
    print(f"Screenshots saved to {SCRATCH_DIR}")


if __name__ == "__main__":
    main()
