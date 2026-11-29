import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { resolve } from 'node:path';

import { startStaticServer } from '../internals/next-compat/shared/src/suite/static-server';
import { runCommand } from './browser-process';

const kind = process.env.CI_INTEGRATION;
const targets = (process.env.CI_TARGETS ?? '').split(',').filter(Boolean);
if (!targets.length) {
	throw new Error('An integration target is required.');
}
const failures: string[] = [];
const results: string[] = [];
mkdirSync('.ci-reports', { recursive: true });

const poolLimit = Math.min(
	5,
	Math.max(2, Math.floor(availableParallelism() / 3))
);

const runPool = async function runPool<Item>(
	items: readonly Item[],
	limit: number,
	worker: (item: Item) => Promise<void>
) {
	let cursor = 0;
	const slots = Math.max(1, Math.min(limit, items.length));
	await Promise.all(
		Array.from({ length: slots }, async () => {
			while (cursor < items.length) {
				const item = items[cursor];
				cursor += 1;
				if (item !== undefined) {
					// oxlint-disable-next-line no-await-in-loop -- Worker pulls the next queued item after finishing its current one.
					await worker(item);
				}
			}
		})
	);
};

const exampleGroupFor = function exampleGroupFor(target: string): string {
	const groups: Record<string, string> = {
		astro: 'astro-demo',
		'astro-static': 'astro-demo',
		html: 'script-tag',
		nuxt: 'nuxt',
		'nuxt-prerender': 'nuxt',
		'nuxt-static': 'nuxt',
		'nuxt-vapor': 'nuxt-vapor',
		'nuxt-vapor-future': 'nuxt-vapor',
		sveltekit: 'sveltekit-demo',
		'tanstack-start': 'tanstack-start',
		'tanstack-start-same-origin': 'tanstack-start',
		'tanstack-start-static': 'tanstack-start',
		'tanstack-start-streamed': 'tanstack-start',
	};
	return groups[target] ?? target;
};

const groupExampleTargets = function groupExampleTargets(
	selected: readonly string[]
): string[][] {
	const grouped = new Map<string, string[]>();
	for (const target of selected) {
		const group = exampleGroupFor(target);
		const list = grouped.get(group) ?? [];
		list.push(target);
		grouped.set(group, list);
	}
	return [...grouped.values()].sort((left, right) => right.length - left.length);
};

const check = async function check(
	name: string,
	command: string[],
	env = process.env
) {
	const start = Date.now();
	try {
		await runCommand(command, { env });
		results.push(
			`| ${name} | Passed | ${((Date.now() - start) / 1000).toFixed(1)}s |`
		);
	} catch (error) {
		const message = String(error);
		failures.push(name);
		results.push(
			`| ${name} | Failed | ${((Date.now() - start) / 1000).toFixed(1)}s |`
		);
		writeFileSync(
			`.ci-reports/${name.replaceAll(/[^a-z0-9-]/giu, '-')}.log`,
			message
		);
		process.stderr.write(`${message}\n`);
	}
};

const parity = async function parity() {
	await runCommand([
		'bun',
		'turbo',
		'run',
		'build',
		'--concurrency=4',
		...targets.map((target) => `--filter=@c15t/storybook-${target}`),
	]);
	const servers: Awaited<ReturnType<typeof startStaticServer>>[] = [];
	const env: NodeJS.ProcessEnv = {
		...process.env,
		PARITY_FRAMEWORKS: targets.join(','),
	};
	try {
		for (const target of targets) {
			// oxlint-disable-next-line no-await-in-loop -- Keep each server's cleanup registered before starting another.
			const server = await startStaticServer(
				resolve(`apps/storybook-${target}/storybook-static`)
			);
			servers.push(server);
			env[`${target.toUpperCase()}_STORYBOOK_URL`] = server.url;
		}
		await Promise.all([
			check(
				'Framework parity',
				[
					'bun',
					'run',
					'--cwd',
					'apps/parity-runner',
					'test:parity',
					'--ignore-snapshots',
				],
				env
			),
			...targets.map((target, index) =>
				check(
					`${target} interactions`,
					['bun', 'run', '--cwd', `apps/storybook-${target}`, 'test-storybook'],
					{ ...env, STORYBOOK_URL: servers[index]?.url ?? '' }
				)
			),
		]);
	} finally {
		await Promise.all(servers.map((server) => server.close()));
	}
};

const runExamples = async function runExamples() {
	const groups = groupExampleTargets(targets);
	await runPool(groups, poolLimit, async (group) => {
		for (const target of group) {
			// oxlint-disable-next-line no-await-in-loop -- Targets sharing a fixture directory run sequentially to avoid build collisions.
			await check(
				`${target} example`,
				['bun', 'run', '--cwd', 'internals/fixtures/acceptance', 'test'],
				{ ...process.env, EXAMPLE_TARGET: target }
			);
		}
	});
};

const runStarters = async function runStarters() {
	await runPool(targets, poolLimit, async (target) => {
		await check(
			`${target} starter`,
			[
				'bun',
				'run',
				'--cwd',
				'internals/fixtures/acceptance',
				'test:starters',
			],
			{ ...process.env, STARTER_TARGET: target }
		);
	});
};

const runCompat = async function runCompat() {
	await runPool(targets, poolLimit, async (target) => {
		await check(`Next ${target}`, [
			'bun',
			'turbo',
			'run',
			'test:compat',
			`--filter=@c15t/next-compat-${target}`,
		]);
	});
};

try {
	if (kind === 'examples') {
		await runExamples();
	} else if (kind === 'starters') {
		await runStarters();
	} else if (kind === 'compat') {
		await runCompat();
	} else if (kind === 'parity') {
		await parity();
	} else if (kind === 'journeys') {
		await check(
			'SSR consent journeys',
			['bun', 'run', '--cwd', 'internals/fixtures/acceptance', 'test:ssr'],
			{ ...process.env, C15T_E2E_APPS: targets.join(',') }
		);
	} else if (kind === 'styles') {
		await runCommand(['bun', 'run', 'compat:styles:build', '--concurrency=8']);
		await Promise.all([
			check('CSS compatibility', ['bun', 'run', 'compat:styles:verify']),
			check('Tailwind framework matrix', [
				'bun',
				'run',
				'compat:styles:matrix',
			]),
		]);
	} else {
		throw new Error(`Unknown integration: ${kind}`);
	}
} finally {
	const summary = `## Browser integration: ${kind}\n\n| Contract | Result | Duration |\n| --- | --- | --- |\n${results.join('\n')}\n`;
	writeFileSync(`.ci-reports/${kind}.md`, summary);
	if (process.env.GITHUB_STEP_SUMMARY) {
		appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
	}
}
if (failures.length) {
	throw new Error(`Failed integration contracts: ${failures.join(', ')}`);
}
