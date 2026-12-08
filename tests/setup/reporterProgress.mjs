import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { DefaultReporter } from '@jest/reporters';

import { timeInMinutes } from './runPace.mjs';

const MINUTE = 60_000;

// The reporter of jest as it is, with the time of its progress block told in minutes and seconds
// (tests/setup/runPace.mjs). The block is made by the status the reporter keeps; only its text is
// read on the way out, the lines stay as many as they were.
// Once a minute it also tells how far the run is: the line goes to the output when the output is not
// a terminal (a log, where jest draws no progress block), and always over one file,
// node_modules/.cache/cartlify-tests/progress.txt, so anyone can see where any run is
export default class ProgressInMinutes extends DefaultReporter {
  constructor(globalConfig, ...args) {
    super(globalConfig, ...args);

    const status = this._status;
    const get = status.get.bind(status);
    status.get = () => {
      const block = get();
      return { ...block, content: timeInMinutes(block.content) };
    };

    this.progressFile = path.join(
      globalConfig.rootDir,
      'node_modules',
      '.cache',
      'cartlify-tests',
      'progress.txt',
    );
    this.toLog = !process.stdout.isTTY;
    this.files = { done: 0, failed: 0, total: 0 };
    this.startedAt = Date.now();
    this.timer = null;
  }

  onRunStart(aggregatedResults, options) {
    super.onRunStart(aggregatedResults, options);
    this.startedAt = Date.now();
    this.files = { done: 0, failed: 0, total: aggregatedResults.numTotalTestSuites };
    this.tellProgress();
    this.timer = setInterval(() => this.tellProgress(), MINUTE);
    this.timer.unref();
  }

  onTestResult(test, testResult, aggregatedResults) {
    super.onTestResult(test, testResult, aggregatedResults);
    this.files.done += 1;
    if (testResult.numFailingTests > 0 || testResult.testExecError) this.files.failed += 1;
  }

  onRunComplete(testContexts, aggregatedResults) {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.tellProgress(true);
    return super.onRunComplete(testContexts, aggregatedResults);
  }

  // files done of all, the time passed, and the time left at the pace of this run
  tellProgress(ended = false) {
    const { done, failed, total } = this.files;
    const passedMs = Date.now() - this.startedAt;
    const percent = total ? Math.floor((done / total) * 100) : 0;
    const minutes = (ms) => `${Math.round(ms / MINUTE)} min`;
    const left =
      ended || !done || !total ? '' : `, ~${minutes((passedMs / done) * (total - done))} left`;
    const line =
      `progress: ${done}/${total} files (${percent}%), ${failed} failed, ` +
      `${minutes(passedMs)} passed${left}${ended ? ', ended' : ''}`;

    try {
      mkdirSync(path.dirname(this.progressFile), { recursive: true });
      writeFileSync(this.progressFile, `${new Date().toISOString()} ${line}\n`);
    } catch {
      // the file only helps to look at a run; a run never stops for it
    }
    if (this.toLog) process.stderr.write(`${line}\n`);
  }
}
