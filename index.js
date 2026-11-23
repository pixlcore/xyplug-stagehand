// Stagehand wrapper for xyOps
// Copyright (c) 2025 - 2026 PixlCore LLC
// MIT License

import { Stagehand } from "@browserbasehq/stagehand";
import { chromium } from "playwright-core";
import { unlinkSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { basename, extname } from 'node:path';

globalThis.AI_SDK_LOG_WARNINGS = false;

function sleep(ms) {
	return new Promise(resolve => setTimeout(resolve, ms));
};

const app = {
	
	job: null,
	params: null,
	stagehand: null,
	browser: null,
	context: null,
	page: null,
	output: {},
	captures: [],
	pendingDownloads: new Map(),
	steps: [],
	stepIdx: 0,
	
	async run() {
		// read in data from xyops
		const chunks = [];
		for await (const chunk of process.stdin) { chunks.push(chunk); }
		let job = this.job = JSON.parse( chunks.join('') );
		let params = this.params = job.params;
		
		// apply defaults and normalization on some params
		params.verbose = parseInt( params.verbose || 0 );
		params.width = parseInt( params.width || 1280 );
		params.height = parseInt( params.height || 720 );
		params.aiTimeout = parseInt( params.aiTimeout || 60000 );
		params.domTimeout = parseInt( params.domTimeout || 3000 );
		params.navTimeout = parseInt( params.navTimeout || 30000 );
		params.stepDelay = parseInt( params.stepDelay || 1000 );
		params.video = ('' + (params.video || 'none')).toLowerCase();
		
		this.logVerbose("Job Parameters: " + JSON.stringify(params));
		
		// setup stagehand opts
		let sh_opts = {
			env: "LOCAL",
			model: {
				modelName: params.ai_model_name || 'openai/gpt-6.2-sol',
				apiKey: process.env.AI_API_KEY || ''
			},
			verbose: params.verbose || 0,
			cacheDir: "cache",
			logInferenceToFile: params.ai_log_inference || false,
			domSettleTimeout: params.domTimeout,
			
			localBrowserLaunchOptions: {
				// Resolve the exact Chromium revision installed by our pinned Playwright CLI.
				executablePath: chromium.executablePath(),
				headless: true,
				viewport: { 
					width: params.width || 1280,
					height: params.height || 720
				},
				deviceScaleFactor: params.scale || 1.0, // Display scaling
				ignoreHTTPSErrors: params.ssl_cert_bypass || false, // Ignore certificate errors
				locale: params.locale || 'en-US', // Set browser language
				downloadsPath: './downloads', // Download directory
				acceptDownloads: true, // Allow downloads
				
				args: [
					// "--remote-debugging-port=9222",
					// "--remote-debugging-address=127.0.0.1",
					"--no-sandbox",
					"--disable-setuid-sandbox",
					"--disable-dev-shm-usage",
					"--disable-gpu",

					// Playwright usually adds these automatically; safe either way:
					"--disable-background-networking",
					"--no-first-run",
					"--no-default-browser-check",
					"--disable-features=TranslateUI",
				],
				
				// Optional: your own Chrome profile dir
				userDataDir: "./profile",
				// keep it between runs
				preserveUserDataDir: true,
			}
		};
		
		if (params.ai_base_url) {
			sh_opts.model.baseURL = params.ai_base_url;
		}
		if (params.ai_system_prompt) {
			sh_opts.systemPrompt = params.ai_system_prompt;
		}
		
		// Make sure our writable runtime dirs exist before Stagehand / Chrome launch.
		// Stagehand 3.6+ expects a custom userDataDir to exist before init.
		[ 'downloads', 'profile', 'cache' ].forEach( (dir) => {
			if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
		} );
		
		// at vebose level 2, dump job data and env to downloads
		if (params.verbose >= 2) {
			writeFileSync( 'downloads/job.json', JSON.stringify(job, null, "\t") + "\n" );
			writeFileSync( 'downloads/env.json', JSON.stringify(process.env, null, "\t") + "\n" );
		}
		
		console.log(`🔵 Initializing Stagehand...`);
		this.logVerbose( "Stagehand Config: " + JSON.stringify(sh_opts) );
		
		// init stagehand
		let stagehand = this.stagehand = new Stagehand(sh_opts);
		await stagehand.init();
		
		// Connect Playwright to Stagehand's browser
		let browser = this.browser = await chromium.connectOverCDP({
			wsEndpoint: stagehand.connectURL(),
		});
		
		// A new Playwright context does not inherit Stagehand's default context options.
		// Apply these settings here as well, since this is the context our steps use.
		var ctx_opts = {
			viewport: { width: params.width, height: params.height },
			deviceScaleFactor: params.scale || 1.0,
			ignoreHTTPSErrors: params.ssl_cert_bypass || false,
			locale: params.locale || 'en-US',
			acceptDownloads: true
		};
		if (params.video != 'none') {
			ctx_opts.recordVideo = {
				dir: 'downloads',
				size: {
					width: params.width || 1280,
					height: params.height || 720
				},
			};
		}
		let context = this.context = await browser.newContext(ctx_opts);
		
		// Listen before creating the main page, and handle downloads from popups too.
		context.on('page', (page) => {
			page.on('download', (download) => this.saveDownload(download));
		});
		
		let page = this.page = await context.newPage();
		
		page.setDefaultTimeout( params.domTimeout );
		page.setDefaultNavigationTimeout( params.navTimeout );
		
		context.on("response", async (res) => {
			const url = res.url();
			const status = res.status();
			const headers = res.headers();
			
			this.logVerbose(`🌎 Network Request [${status}] ${url}`);
			
			let step = this.captures.find( (step) => {
				return !!url.includes( step.url );
			} );
			if (!step) return;
			
			if (!this.output.captures) this.output.captures = [];
			let capture = { url, status, headers };
			let data = null;
			
			console.log(`🟢 Request Captured [${res.status()}] ${url}`);
			
			try {
				const ct = headers["content-type"] || "";
				if (ct.includes("application/json")) {
					data = await res.json();
					this.logVerbose( "JSON Captured: " + JSON.stringify(data) );
				}
				else {
					data = await res.text();
					this.logVerbose( "Text Captured: " + data );
				}
			} 
			catch (e) {
				console.error("🛑 Error reading response body: ", e.message);
			}
			
			if (step.download) {
				// download as file
				var file = 'downloads/' + url.replace(/^\w+\:\/\/[^\/]+\//, '').replace(/\/$/, '').replace(/[^\w\-\.]+/g, '_').toLowerCase();
				
				if (!file.match(/\.\w+$/) && headers["content-type"] && headers["content-type"].match(/^\w+\/(\w+)/)) {
					file += '.' + RegExp.$1;
				}
				if (!file.match(/\.\w+$/)) {
					file += '.bin';
				}
				
				var payload = data;
				if (typeof(data) == 'object') {
					payload = step.pretty ? JSON.stringify(data, null, "\t") : JSON.stringify(data);
					payload += "\n";
				}
				
				// auto-increment file number if exists
				var file_num = 0;
				var orig_file = file;
				while (existsSync(file) || this.pendingDownloads.has(file)) {
					file_num++;
					file = orig_file.replace( /(\.\w+)$/, '-' + file_num + '$1' );
				}
				
				writeFileSync( file, payload );
				capture.filename = basename(file);
			}
			else {
				// include in job data
				capture.response = data;
			}
			
			this.output.captures.push(capture);
		});
		
		await this.compileScript();
		if (!this.steps.length) throw new Error("Cannot run script: No steps found.");
		
		await this.runScript();
		await this.finish();
	},
	
	async compileScript() {
		// compile text script into JSON, if needed
		const params = this.params;
		
		// if script is already an object, we done
		if ((typeof(params.script) == 'object')) {
			this.steps = params.script.steps || [];
			return;
		}
		
		// if script is already json-text, just parse it
		if (params.script.trim().match(/^\{[\S\s]+\}$/)) {
			params.script = JSON.parse( params.script );
			this.steps = params.script.steps;
			return;
		}
		
		// parse as line-delimited instructions
		params.script.trim().split(/\n/).forEach( (line) => {
			line = line.trim();
			if (!line.match(/^\w/)) return; // ignore blanks and comments
			
			if (line.match(/^navigate\:?\s+(to\s+)?(\S+)$/i)) {
				this.steps.push({ type: 'navigate', url: RegExp.$2 });
			}
			else if (line.match(/^capture\:?\s+(\S+)$/i)) {
				this.steps.push({ type: 'capture', url: RegExp.$1 });
			}
			else if (line.match(/^extract\:?\s+/i)) {
				this.steps.push({ type: 'extract', prompt: line });
			}
			else if (line.match(/^evaluate\:?\s+(.+)$/i)) {
				this.steps.push({ type: 'evaluate', script: RegExp.$1 });
			}
			else if (line.match(/^sleep\:?\s+(for\s+)?(\d+)$/i)) {
				this.steps.push({ type: 'sleep', duration: parseInt(RegExp.$2) });
			}
			else {
				this.steps.push({ type: 'action', prompt: line });
			}
		} );
	},
	
	async runScript() {
		// here we go, run all steps
		try { 
			for (const step of this.steps) {
				await this.runStep(step);
			}
		}
		catch (err) {
			// a step failed, but the user may have "always" steps that must run no matter what
			// for e.g. a logout sequence
			var alwaysSteps = this.steps.filter( function(step) { return !!step.always } );
			if (alwaysSteps.length) {
				for (const step of alwaysSteps) {
					await this.runAlwaysStep(step);
				}
			}
			
			// throw original error regardless of always steps or their result
			throw err;
		}
	},
	
	getStepDescription(step) {
		// get step description text based on type and other props
		let desc = '';
		
		switch (step.type) {
			case 'navigate': desc = `Navigating to: ` + step.url; break;
			case 'capture': desc = `Capturing network requests for: ` + step.url; break;
			case 'action': desc = `Taking action: ` + step.prompt; break;
			case 'extract': desc = `Extracting data: ` + step.prompt; break;
			case 'setViewport': desc = `Setting viewport size: ` + step.width + 'x' + step.height; break;
			case 'click': desc = `Clicking on: ` + step.selectors.join(', '); break;
			case 'doubleClick': desc = `Double-clicking on: ` + step.selectors.join(', '); break;
			case 'change': desc = `Changing form element: ` + step.selectors.join(', ') + ` to: ` + step.value; break;
			case 'keyDown': desc = `Pressing key: ` + step.key; break;
			case 'keyUp': desc = `Releasing key: ` + step.key; break;
			case 'text': desc = `Typing text: ` + (step.text ?? step.value); break;
			case 'evaluate': desc = `Evaluating JavaScript: ` + step.script; break;
			case 'reload': desc = `Reloading page.`; break;
			case 'sleep': desc = `Sleeping for ${step.duration}ms.`; break;
			case 'waitFor': desc = `Waiting for: ` + step.selectors.join(', '); break;
		}
		
		return desc;
	},
	
	async runStep(step) {
		// run a single step
		let func = 'runStep_' + step.type;
		if (!this[func]) {
			// throw new Error("Unknown step type: " + step.type);
			this.logWarning( `Skipping unknown step type: ` + step.type );
			return;
		}
		
		const prefix = `🔵 Step ${ Math.floor(this.stepIdx + 1) }/${ this.steps.length }: `;
		console.log( prefix + this.getStepDescription(step) );
		
		await this[func](step);
		
		// update progress
		this.stepIdx++;
		if (this.job.xy) console.log( JSON.stringify({ xy:1, progress:this.stepIdx / this.steps.length }) );
		
		// sanity sleep between steps
		await sleep( this.params.stepDelay );
	},
	
	async runAlwaysStep(step) {
		// run a single step in "always" mode (e.g. a logout sequence)
		let func = 'runStep_' + step.type;
		if (!this[func]) {
			// throw new Error("Unknown step type: " + step.type);
			this.logWarning( `Skipping unknown step type: ` + step.type );
			return;
		}
		
		const prefix = `🟣 Exit Step: `;
		console.log( prefix + this.getStepDescription(step) );
		
		try { await this[func](step); }
		catch (err) {
			// step failed, but keep going anyway (always mode)
			this.logWarning( `Exit Step Failed: ` + err );
		}
		
		// sanity sleep between steps
		await sleep( this.params.stepDelay );
	},
	
	async runStep_navigate(step) {
		// nav to new url
		// step: { url, timeout?, waitUntil? }
		if (!step.url || (typeof(step.url) != 'string') || !step.url.match(/^\w+\:\/\/\S+$/)) {
			throw new Error("Navigate: Invalid URL: " + step.url);
		}
		
		await this.page.goto( step.url, { timeout: step.timeout || this.params.navTimeout, waitUntil: step.waitUntil || "load" } );
	},
	
	async runStep_reload(step) {
		// reload current page
		// step: { timeout?, waitUntil? }
		await this.page.reload({ timeout: step.timeout || this.params.navTimeout, waitUntil: step.waitUntil || 'load' });
	},
	
	async runStep_capture(step) {
		// add network capture
		// step: { url }
		if (!step.url || (typeof(step.url) != 'string')) {
			throw new Error("Capture: Invalid match: " + step.url);
		}
		this.captures.push( step );
	},
	
	async runStep_action(step) {
		// take action using AI
		// step: { prompt, timeout? }
		if (!step.prompt) throw new Error("Action: No prompt specified.");
		
		let result = await this.stagehand.act( step.prompt, { 
			variables: process.env, 
			timeout: step.timeout || this.params.aiTimeout,
			page: this.page 
		} );
		if (!result || !result.success) throw new Error("Action failed: " + result.actionDescription + ": " + result.message);
	},
	
	async runStep_extract(step) {
		// extract data using AI
		// step: { prompt, timeout? }
		if (!step.prompt) throw new Error("Extract: No prompt specified.");
		
		// Use Stagehand's default { extraction: string } schema. An untyped
		// value (z.any()) is rejected by OpenAI's structured outputs.
		const { extraction } = await this.stagehand.extract( step.prompt, {
			page: this.page,
			timeout: step.timeout || this.params.aiTimeout
		});
		if (!extraction) throw new Error("Extraction failed: " + step.prompt);
		
		// Decode JSON objects and arrays, including a single Markdown code block.
		// Keep the original text if it isn't a complete JSON object or array.
		let result = extraction;
		const json = extraction.trim().replace(/^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i, '$1').trim();
		if (json.startsWith('{') || json.startsWith('[')) {
			try { result = JSON.parse(json); }
			catch { /* Leave the original extraction as text. */ }
		}
		
		if (!this.output.extractions) this.output.extractions = [];
		
		this.output.extractions.push({ 
			prompt: step.prompt,
			result: result
		});
	},
	
	async runStep_setViewport(step) {
		// change viewport size
		// step: { width, height }
		if (!step.width || !step.height) throw new Error("setViewPort: width and/or height missing.");
		
		await this.page.setViewportSize({ width: step.width, height: step.height });
	},
	
	async runStep_click(step) {
		// click the mouse on a target
		// step: { selectors, offsetX?, offsetY? }
		var locator = this.buildLocatorFromStep(step);
		
		const clickOptions = {
			timeout: this.params.domTimeout,
		};
		
		// DevTools uses offsetX/offsetY; Playwright uses position: { x, y }
		if (typeof step.offsetX === "number" && typeof step.offsetY === "number") {
			clickOptions.position = { x: step.offsetX, y: step.offsetY };
		}
		
		await locator.click(clickOptions);
	},
	
	async runStep_doubleClick(step) {
		// double-click the mouse on a target
		// step: { selectors, offsetX?, offsetY? }
		var locator = this.buildLocatorFromStep(step);
		
		const clickOptions = {
			timeout: this.params.domTimeout,
		};
		
		// DevTools uses offsetX/offsetY; Playwright uses position: { x, y }
		if (typeof step.offsetX === "number" && typeof step.offsetY === "number") {
			clickOptions.position = { x: step.offsetX, y: step.offsetY };
		}
		
		await locator.dblclick(clickOptions);
	},
	
	async runStep_change(step) {
		// change a form element's value
		// step: { selectors, value }
		var locator = this.buildLocatorFromStep(step);
		let value = step.value ?? "";
		
		// handle stagehand-style %placeholder% variables
		value = value.toString().replace( /\%(\w+)\%/g, function(m_all, m_g1) {
			if (!process.env[ m_g1 ]) throw new Error("Environment variable not found: " + m_g1);
			return process.env[ m_g1 ];
		} );
		
		await locator.fill(value, { timeout: this.params.domTimeout });
	},
	
	async runStep_keyDown(step) {
		// simulate pressing a key
		// step: { key }
		if (!step.key) throw new Error("keyDown: Missing key to hit.");
		
		await this.page.keyboard.down(step.key);
	},
	
	async runStep_keyUp(step) {
		// simulate releasing a key
		// step: { key }
		if (!step.key) throw new Error("keyUp: Missing key to release.");
		
		await this.page.keyboard.up(step.key);
	},
	
	async runStep_text(step) {
		// simulate typing a text string
		// step: { text }
		if (!step.text) throw new Error("Text: Missing text to enter.");
		
		let value = step.text ?? step.value;
		
		// handle stagehand-style %placeholder% variables
		value = value.toString().replace( /\%(\w+)\%/g, function(m_all, m_g1) {
			if (!process.env[ m_g1 ]) throw new Error("Environment variable not found: " + m_g1);
			return process.env[ m_g1 ];
		} );
		
		await this.page.keyboard.insertText( value );
	},
	
	async runStep_evaluate(step) {
		// run a JavaScript code snippet
		// step: { script }
		if (!step.script) throw new Error("Evaluate: Missing script code to execute.");
		
		let value = step.script;
		
		// handle stagehand-style %placeholder% variables
		value = value.toString().replace( /\%(\w+)\%/g, function(m_all, m_g1) {
			if (!process.env[ m_g1 ]) throw new Error("Environment variable not found: " + m_g1);
			return process.env[ m_g1 ];
		} );
		
		const result = await this.page.evaluate( value );
		
		if (!this.output.evaluations) this.output.evaluations = [];
		this.output.evaluations.push({
			script: step.script,
			result: result
		});
	},
	
	async runStep_sleep(step) {
		// sleep for the specified interval
		// step: { delay }
		if (!step.duration) throw new Error("Sleep: Missing duration (ms) to sleep for.");
		
		await sleep( step.duration );
	},
	
	async runStep_waitFor(step) {
		// wait for selectors to be visible
		// step: { selectors, state?, timeout? }
		var locator = this.buildLocatorFromStep(step);
		
		await locator.waitFor({
			state: step.state || 'visible',
			timeout: step.timeout || this.params.domTimeout
		});
	},
	
	/**
	 * Map a single raw Chrome selector string (e.g. "aria/Username")
	 * to a Playwright Locator.
	 */
	locatorFromSelector(rawSelector) {
		if (!rawSelector || typeof rawSelector !== "string") return null;
		let page = this.page;
		
		// Normalize 'pierce/' (Chrome's deep selector) by stripping the prefix.
		// We lose the shadow-boundary semantics, but in many apps it's still fine.
		if (rawSelector.startsWith("pierce/")) {
			rawSelector = rawSelector.slice("pierce/".length);
		}
		
		// 1) aria/ label → getByLabel (good for "Username", "Email Address", etc.)
		if (rawSelector.startsWith("aria/")) {
			const name = rawSelector.slice("aria/".length).trim();
			if (!name || name === "*") return null;
			return page.getByLabel(name);
		}
		
		// 2) text/ → getByText
		if (rawSelector.startsWith("text/")) {
			const text = rawSelector.slice("text/".length);
			// Chrome sometimes uses "text/*" as a wildcard; skip those
			if (!text || text === "*") return null;
			return page.getByText(text, { exact: false });
		}
		
		// 3) xpath/ or xpath// → locator('xpath=...')
		if (rawSelector.startsWith("xpath/")) {
			// Normalize xpath//... → //...
			const expr = rawSelector.replace(/^xpath\/+/, "//");
			return page.locator(`xpath=${expr}`);
		}
		
		// 4) explicit XPath looking selector (starts with // or (//)
		if (rawSelector.startsWith("//") || rawSelector.startsWith("(//")) {
			return page.locator(`xpath=${rawSelector}`);
		}
		
		// 5) Chrome CSS "pierce" selectors with >>>; Playwright uses >> for deep
		if (rawSelector.includes(">>>")) {
			const converted = rawSelector.replace(/>>>/g, ">>");
			return page.locator(converted);
		}
		
		// 6) catch-all: treat as CSS selector
		return page.locator(rawSelector);
	},

	/**
	 * Build a single Playwright Locator from a DevTools selector list:
	 *	 "selectors": [ ["aria/Email Address"], ["#LoginEmail"], ["xpath///*[@id=\"LoginEmail\"]"] ]
	 */
	buildLocatorFromStep(step) {
		if (!step.selectors || !Array.isArray(step.selectors)) {
			throw new Error(`Step of type '${step.type}' has no selectors`);
		}
		
		const locators = [];
		
		for (const selectorGroup of step.selectors) {
			if (selectorGroup.length === 0) continue;
			// DevTools uses an array of candidate strings per "group".
			// We’ll just take the first one in each group; FUTURE: get fancier here.
			const raw = Array.isArray(selectorGroup) ? selectorGroup[0] : selectorGroup;
			const loc = this.locatorFromSelector(raw);
			if (loc) locators.push(loc);
		}
		
		if (!locators.length) {
			throw new Error(`Could not build any locator for step type: ${step.type}`);
		}
		
		// Chain them with .or() so whichever resolves can be used.
		let combined = locators[0];
		for (let i = 1; i < locators.length; i++) {
			combined = combined.or(locators[i]);
		}
		
		// To avoid strict-mode multi-match errors, just take the first match
		return combined.first();
	},
	
	async archiveInferenceLog() {
		// if present, compress inference logs into archive in downloads dir
		if (!this.params || !this.params.ai_log_inference) return;
		if (!existsSync('inference_summary')) return;
		
		this.logVerbose( 
			execSync('/bin/tar zcf ./downloads/inference_summary.tar.gz ./inference_summary/*', { encoding: 'utf8' }) 
		);
	},
	
	saveDownload(download) {
		// Keep the suggested name inside downloads and visible to the job's output glob.
		const filename = basename(download.suggestedFilename().replace(/\\/g, '/')).replace(/^\.+/, '') || 'download';
		const ext = extname(filename);
		const stem = basename(filename, ext);
		let file = 'downloads/' + filename;
		let fileNumber = 0;
		
		// Reserve a distinct path even if another download is still writing to it.
		while (existsSync(file) || this.pendingDownloads.has(file)) {
			fileNumber++;
			file = 'downloads/' + stem + '-' + fileNumber + ext;
		}
		
		// Playwright discards its temporary copy at context close. saveAs() waits
		// for the transfer to complete and saves a separate copy for xyRun.
		const pending = download.saveAs(file)
			.then(() => console.log(`🟢 Download saved: ${basename(file)}`))
			.catch((err) => this.logWarning(`Failed to save download ${basename(file)}: ${err.message}`))
			.finally(() => this.pendingDownloads.delete(file));
		this.pendingDownloads.set(file, pending);
	},
	
	async closeBrowser() {
		// Include transfers that start while we are waiting for earlier ones.
		while (this.pendingDownloads.size) await Promise.all(this.pendingDownloads.values());
		if (this.context) await this.context.close();
		if (this.stagehand) await this.stagehand.close();
	},
	
	async finish() {
		// finish up
		let params = this.params;
		
		// did we capture a video?
		let video_path = '';
		if (params.video != 'none') {
			video_path = await this.page.video().path();
		}
		
		// close things
		await this.closeBrowser();
		
		// if user only wants video on error, delete it now
		if (video_path && (params.video != 'always')) {
			try { unlinkSync( video_path ); }
			catch (err) { this.logWarning(`Failed to delete video file: ` + err); }
		}
		
		// if user asked for logInferenceToFile, we need to tarball it up
		if (params.ai_log_inference) {
			await this.archiveInferenceLog();
		}
		
		console.log ( `✅ Completed all steps.` );
		
		// complete xyops job
		if (this.job.xy) console.log( JSON.stringify({ 
			xy: 1, 
			code: 0,
			description: 'Success',
			data: this.output, 
			files: [ 'downloads/*' ] 
		}) );
		
		// sanity exit after 1s (stagehand has trouble shutting down sometimes)
		var timer = setTimeout( function() { process.exit(0); }, 1000 );
		timer.unref();
	},
	
	logWarning(msg) {
		// only log if verbose mode is non-zero
		console.error(`🟠 Warning: ` + msg);
	},
	
	logVerbose(msg) {
		// only log if verbose mode is non-zero
		if (this.params.verbose) console.log(msg);
	}
	
}; // app

app.run().catch( async (err) => {
	// universal error catch
	console.error( `🛑 Error: ` + err, err );
	
	await app.closeBrowser();
	
	await app.archiveInferenceLog();
	
	if (app.job && app.job.xy) console.log( JSON.stringify({ 
		xy: 1, 
		code: 1, 
		description: '' + err,
		data: app.output, 
		files: [ 'downloads/*' ] 
	}) );
	
	process.exit(1);
});
