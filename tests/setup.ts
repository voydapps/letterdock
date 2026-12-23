// Vitest global setup: a test that hangs says where (see fakes/stuckReport.ts).
import { beforeEach } from 'vitest';
import { watchTest } from './fakes/stuckReport';

beforeEach((ctx) => watchTest(ctx.task.name, ctx.task.timeout));
