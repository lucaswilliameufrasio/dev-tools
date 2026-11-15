import { describe, expect, it } from 'vitest';
import { codecSupport, markChosen, pendingCodecs, type CodecCandidate } from './codecSupport';

const codecs: readonly CodecCandidate[] = [
	{ id: 'a', label: 'A', mimes: ['audio/a', 'audio/a-alt'] },
	{ id: 'b', label: 'B', mimes: ['audio/b'] }
];

describe('codecSupport', () => {
	it('starts undecided and accepts a codec when any mime matches', () => {
		expect(pendingCodecs(codecs)).toEqual([
			{ id: 'a', label: 'A', accepted: undefined, chosen: false },
			{ id: 'b', label: 'B', accepted: undefined, chosen: false }
		]);
		expect(codecSupport(codecs, (mime) => mime === 'audio/a-alt')).toEqual([
			{ id: 'a', label: 'A', accepted: true, chosen: false },
			{ id: 'b', label: 'B', accepted: false, chosen: false }
		]);
		expect(codecSupport(codecs, () => false).every((codec) => codec.accepted === false)).toBe(true);
	});

	it('marks only the first accepted codec as the one that will be written', () => {
		const probed = codecSupport(codecs, () => true);
		expect(markChosen(probed).map((codec) => codec.chosen)).toEqual([true, false]);
		expect(markChosen(codecSupport(codecs, () => false)).some((codec) => codec.chosen)).toBe(false);
	});
});
