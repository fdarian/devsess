// Spawned by the daemon in tests: publishes on its first tick, as a service does the moment its server is listening,
// and writes the daemon's response to the file named by argv[2].
const net = require('node:net');
const fs = require('node:fs');

const socket = net.createConnection(process.env.DEVSESS_SOCKET);
socket.on('connect', () =>
	socket.write(
		`${JSON.stringify({
			version: 1,
			requestId: 'early',
			method: 'publish',
			params: {
				runId: process.env.DEVSESS_RUN_ID,
				service: process.env.DEVSESS_SERVICE,
				instanceId: process.env.DEVSESS_INSTANCE_ID,
				value: { url: 'http://early.test:4000' },
			},
		})}\n`,
	),
);
let received = '';
socket.on('data', (chunk) => {
	received += chunk;
	if (!received.includes('\n')) return;
	// Renamed into place so a reader never sees a half-written file.
	fs.writeFileSync(`${process.argv[2]}.tmp`, received);
	fs.renameSync(`${process.argv[2]}.tmp`, process.argv[2]);
	socket.destroy();
});
setInterval(() => {}, 60_000);
