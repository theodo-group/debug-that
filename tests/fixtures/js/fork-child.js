// Forked by fork-parent.js: reports once, then waits to be ended
function work(n) {
	const doubled = n * 2;
	return doubled;
}
const total = work(21);
process.send?.({ total });
setInterval(() => {}, 1000);
