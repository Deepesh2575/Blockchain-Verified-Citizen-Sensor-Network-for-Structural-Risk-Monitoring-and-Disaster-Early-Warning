const puppeteer = require('puppeteer-core');
const path = require('path');

const CHROME_PATH = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const OUT_DIR = 'C:\\programming files of my\\sih 2026 project';

async function capture() {
    console.log("Launching headless Chrome with WebGL support...");
    const browser = await puppeteer.launch({
        executablePath: CHROME_PATH,
        headless: "new",
        args: [
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--enable-webgl',
            '--use-gl=angle',
            '--use-angle=swiftshader',
            '--ignore-gpu-blocklist',
            '--window-size=1920,1080'
        ]
    });

    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1920, height: 1080, deviceScaleFactor: 2 });

        console.log("Navigating to Command Center http://localhost:3000...");
        await page.goto('http://localhost:3000', { waitUntil: 'networkidle2', timeout: 30000 });
        await new Promise(r => setTimeout(r, 4000));

        // -------------------------------------------------------------
        // Fig 4.1: Authority Command Center - Tactical Map
        // -------------------------------------------------------------
        console.log("Switching to TACTICAL 3D (God's Eye Cesium Globe)...");
        await page.evaluate(() => {
            const buttons = Array.from(document.querySelectorAll('button, nav div, nav button'));
            const btn = buttons.find(b => b.textContent && b.textContent.includes('TACTICAL 3D'));
            if (btn) btn.click();
        });
        await new Promise(r => setTimeout(r, 6000));

        const fig41_3d = path.join(OUT_DIR, 'fig_4_1_tactical_map_3d.png');
        await page.screenshot({ path: fig41_3d, fullPage: false });
        console.log(`Saved Fig 4.1 3D: ${fig41_3d}`);

        console.log("Switching to NETWORK (2D/3D Tactical Geolocation & BLE Mesh)...");
        await page.evaluate(() => {
            const buttons = Array.from(document.querySelectorAll('button, nav div, nav button'));
            const btn = buttons.find(b => b.textContent && b.textContent.includes('NETWORK'));
            if (btn) btn.click();
        });
        await new Promise(r => setTimeout(r, 5000));

        const fig41_2d = path.join(OUT_DIR, 'fig_4_1_tactical_map_network.png');
        await page.screenshot({ path: fig41_2d, fullPage: false });
        console.log(`Saved Fig 4.1 Network: ${fig41_2d}`);

        console.log("Switching to OVERVIEW (3D Digital Twin & Live Command Overview)...");
        await page.evaluate(() => {
            const buttons = Array.from(document.querySelectorAll('button, nav div, nav button'));
            const btn = buttons.find(b => b.textContent && b.textContent.includes('OVERVIEW'));
            if (btn) btn.click();
        });
        await new Promise(r => setTimeout(r, 4000));

        const fig41_overview = path.join(OUT_DIR, 'fig_4_1_authority_command_center.png');
        await page.screenshot({ path: fig41_overview, fullPage: false });
        console.log(`Saved Fig 4.1 Command Center Overview: ${fig41_overview}`);

        // -------------------------------------------------------------
        // Fig 4.3: Evidence Room Showing Cyber-Physical Threat Flag
        // -------------------------------------------------------------
        console.log("Triggering Cyber-Physical Threat Evidence Room...");
        await page.evaluate(() => {
            const cyberBtn = Array.from(document.querySelectorAll('button')).find(b => 
                b.textContent && b.textContent.includes('CYBER-PHYSICAL THREAT DETECTED')
            );
            if (cyberBtn) {
                cyberBtn.click();
            } else {
                // If button not found, click Evidence button in table
                const evButtons = Array.from(document.querySelectorAll('button')).filter(b => b.textContent === 'Evidence');
                if (evButtons.length > 0) evButtons[0].click();
            }
        });

        // Wait for forensic report synthesis animation (1.2s + buffer)
        await new Promise(r => setTimeout(r, 2500));

        const fig43 = path.join(OUT_DIR, 'fig_4_3_evidence_room_cyber_physical.png');
        await page.screenshot({ path: fig43, fullPage: false });
        console.log(`Saved Fig 4.3: ${fig43}`);

        // Close Evidence Room Modal
        await page.evaluate(() => {
            const closeBtn = document.querySelector('div.fixed button');
            if (closeBtn) closeBtn.click();
        });
        await new Promise(r => setTimeout(r, 1000));

        // -------------------------------------------------------------
        // Fig 4.4: Blockchain Ledger and Parametric Insurance View
        // -------------------------------------------------------------
        console.log("Switching to LEDGER (Hyperledger Fabric & Solidity Parametric Insurance)...");
        await page.evaluate(() => {
            const buttons = Array.from(document.querySelectorAll('button, nav div, nav button'));
            const btn = buttons.find(b => b.textContent && b.textContent.includes('LEDGER'));
            if (btn) btn.click();
        });
        await new Promise(r => setTimeout(r, 3000));

        const fig44_ledger = path.join(OUT_DIR, 'fig_4_4_blockchain_ledger.png');
        await page.screenshot({ path: fig44_ledger, fullPage: false });
        console.log(`Saved Fig 4.4 Ledger: ${fig44_ledger}`);

        console.log("Switching to TOKENOMICS (DePIN Citizen Reward & Parametric Relief)...");
        await page.evaluate(() => {
            const buttons = Array.from(document.querySelectorAll('button, nav div, nav button'));
            const btn = buttons.find(b => b.textContent && b.textContent.includes('TOKENOMICS'));
            if (btn) btn.click();
        });
        await new Promise(r => setTimeout(r, 3000));

        const fig44_tokenomics = path.join(OUT_DIR, 'fig_4_4_tokenomics_depin.png');
        await page.screenshot({ path: fig44_tokenomics, fullPage: false });
        console.log(`Saved Fig 4.4 Tokenomics: ${fig44_tokenomics}`);

        console.log("✅ All screenshots successfully captured!");

    } catch (err) {
        console.error("Capture error:", err);
    } finally {
        await browser.close();
    }
}

capture();
