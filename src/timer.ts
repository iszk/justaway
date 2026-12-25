const maxTimerDelay = 2_147_483_647;

export function schedule(delay: number, callback: () => void): () => void {
	const started = performance.now();
	let timer: NodeJS.Timeout;
	const tick = () => {
		const remaining = delay - (performance.now() - started);
		if (remaining <= 0) {
			callback();
		} else {
			timer = setTimeout(tick, Math.min(maxTimerDelay, Math.ceil(remaining)));
			timer.unref();
		}
	};
	timer = setTimeout(tick, Math.min(maxTimerDelay, delay));
	timer.unref();
	return () => clearTimeout(timer);
}
