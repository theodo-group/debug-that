let count = 0;
function tick() {
	count += 1;
	document.title = `tick ${count}`;
	console.log("tick", count);
}
setInterval(tick, 50);
