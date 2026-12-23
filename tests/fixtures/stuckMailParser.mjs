// A worker like messages/parseSource.ts for the tests: a mail with "HANG" in it never ends, one with "CRASH"
// stops the worker, any other mail gets a fixed answer.
import { parentPort } from 'node:worker_threads';

parentPort.on('message', (job) => {
  const text = Buffer.from(job.source).toString('latin1');
  if (text.includes('CRASH')) process.exit(3);
  while (text.includes('HANG')) {
    /* busy for ever */
  }
  parentPort.postMessage({
    kind: 'done',
    id: job.id,
    value: {
      messageId: null, subject: 'ok', inReplyTo: null, references: null, date: null, from: [], to: [], cc: [], bcc: [], replyTo: [],
      html: null, text: 'read by the worker', tooDeep: false, attachments: [],
    },
  });
});
parentPort.postMessage({ kind: 'started' });
