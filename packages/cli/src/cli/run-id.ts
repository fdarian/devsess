import type { RunRecord } from './registry';

export const shortRunId = (run: RunRecord, runs: ReadonlyArray<RunRecord>) => {
	const otherIds = runs.filter((candidate) => candidate.runId !== run.runId);
	for (
		let length = Math.min(8, run.runId.length);
		length < run.runId.length;
		length += 1
	) {
		const prefix = run.runId.slice(0, length);
		if (
			otherIds.every((candidate) => !candidate.runId.startsWith(prefix)) &&
			runs.every((candidate) =>
				candidate.services.every((service) => service.name !== prefix),
			)
		)
			return prefix;
	}
	return run.runId;
};

export const runSelector = (run: RunRecord, runs: ReadonlyArray<RunRecord>) => {
	const shortId = shortRunId(run, runs);
	return runs.some((candidate) =>
		candidate.services.some((service) => service.name === shortId),
	)
		? `--run ${shortId}`
		: shortId;
};

/** Selects one service of one run; the run ID keeps it unambiguous across checkouts. */
export const serviceSelector = (
	run: RunRecord,
	runs: ReadonlyArray<RunRecord>,
	serviceName: string,
) => `${run.projectName}/${serviceName} --run ${shortRunId(run, runs)}`;
