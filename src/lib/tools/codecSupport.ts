export type CodecCandidate = {
	id: string;
	label: string;
	mimes: readonly string[];
};

export type CodecView = {
	id: string;
	label: string;
	accepted: boolean | undefined;
	chosen: boolean;
};

/** Rows before the browser probe. Nothing is marked accepted yet. */
export function pendingCodecs(codecs: readonly CodecCandidate[]): CodecView[] {
	const rows: CodecView[] = [];
	for (const codec of codecs) {
		rows.push({ id: codec.id, label: codec.label, accepted: undefined, chosen: false });
	}
	return rows;
}

/**
 * A codec is accepted when any of its mime types passes the probe.
 * Callers map `canPlayType` or `MediaRecorder.isTypeSupported` into that boolean.
 */
export function codecSupport(
	codecs: readonly CodecCandidate[],
	supported: (mime: string) => boolean
): CodecView[] {
	const rows: CodecView[] = [];
	for (const codec of codecs) {
		let accepted = false;
		for (const mime of codec.mimes) {
			if (supported(mime)) {
				accepted = true;
				break;
			}
		}
		rows.push({ id: codec.id, label: codec.label, accepted, chosen: false });
	}
	return rows;
}

/** The first accepted codec is the one the tool will write. */
export function markChosen(codecs: readonly CodecView[]): CodecView[] {
	let found = false;
	const rows: CodecView[] = [];
	for (const codec of codecs) {
		const chosen = codec.accepted === true && !found;
		if (chosen) {
			found = true;
		}
		rows.push({ id: codec.id, label: codec.label, accepted: codec.accepted, chosen });
	}
	return rows;
}
