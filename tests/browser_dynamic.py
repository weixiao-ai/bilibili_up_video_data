"""Local-only Playwright smoke test for the dynamic dashboard API and responsive UI."""

import os
from pathlib import Path
from urllib.parse import urljoin

from playwright.sync_api import sync_playwright


BASE_URL = os.environ.get("DASHBOARD_TEST_URL", "http://127.0.0.1:3103")
DOCS = Path(__file__).resolve().parents[1] / "docs"


def main():
    DOCS.mkdir(exist_ok=True)
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True)
        desktop = browser.new_page(viewport={"width": 1440, "height": 1000})
        errors = []
        desktop.on("pageerror", lambda error: errors.append(str(error)))
        api_response = desktop.request.get(urljoin(f"{BASE_URL.rstrip('/')}/", "api/dashboard"), timeout=30_000)
        assert api_response.ok
        expected_video_count = len(api_response.json()["data"]["videos"])
        assert expected_video_count > 1
        response = desktop.goto(BASE_URL, wait_until="networkidle", timeout=30_000)
        assert response and response.ok
        desktop.locator(".video-summary").wait_for(state="visible", timeout=30_000)
        assert desktop.get_by_text(f"共监控 {expected_video_count} 个视频").count() == 1
        assert desktop.get_by_role("heading", name="视频小时趋势").count() == 1
        original_url = desktop.url
        desktop.get_by_role("button", name="切换视频").click()
        options = desktop.locator(".title-options button")
        assert options.count() == expected_video_count
        options.nth(1).click()
        desktop.wait_for_timeout(250)
        assert "bvid=" in desktop.url and desktop.url != original_url
        desktop.get_by_role("button", name="行为联动").click()
        assert desktop.get_by_label("行为指标开关").count() == 1
        desktop.get_by_role("button", name="在线趋势").click()
        date_input = desktop.locator('input[type="date"]')
        maximum = date_input.get_attribute("max")
        assert maximum
        date_input.fill(maximum)
        desktop.wait_for_load_state("networkidle")
        assert f"date={maximum}" in desktop.url
        desktop.screenshot(path=str(DOCS / "dynamic-rds-desktop.png"), full_page=True)

        mobile = browser.new_page(viewport={"width": 390, "height": 844})
        mobile.goto(BASE_URL, wait_until="networkidle", timeout=30_000)
        mobile.locator(".video-summary").wait_for(state="visible", timeout=30_000)
        overflow = mobile.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth")
        assert overflow == 0
        mobile.screenshot(path=str(DOCS / "dynamic-rds-mobile.png"), full_page=True)
        assert not errors, errors
        browser.close()


if __name__ == "__main__":
    main()
