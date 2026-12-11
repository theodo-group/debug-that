// Fixture for the IDE bridge: a loop, a call to step into, values to expand
function total(order) {
	let sum = 0;
	for (const item of order.items) {
		sum += item.price * item.qty;
	}
	return sum;
}

const order = { id: 7, items: [{ price: 2, qty: 3 }, { price: 5, qty: 1 }], tags: new Map([["rush", true]]) };
const first = total(order);
order.items.push({ price: 1, qty: 4 });
const second = total(order);
console.log(`totals ${first} ${second}`);
