package main

import "encoding/binary"

var imaIndexTable = [16]int{
	-1, -1, -1, -1, 2, 4, 6, 8,
	-1, -1, -1, -1, 2, 4, 6, 8,
}

var imaStepTable = [89]int{
	7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31,
	34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143,
	157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544,
	598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878,
	2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894,
	6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818,
	18500, 20350, 22385, 24623, 27086, 29794, 32767,
}

// ImaAdpcmDecoder decodes 4-bit IMA/DVI ADPCM (ATVV high-nibble-first) to signed 16-bit PCM.
type ImaAdpcmDecoder struct {
	Pred      int
	StepIndex int
}

func (d *ImaAdpcmDecoder) Reset(pred, stepIndex int) {
	if pred < -32768 {
		pred = -32768
	} else if pred > 32767 {
		pred = 32767
	}
	if stepIndex < 0 {
		stepIndex = 0
	} else if stepIndex > 88 {
		stepIndex = 88
	}
	d.Pred = pred
	d.StepIndex = stepIndex
}

func (d *ImaAdpcmDecoder) DecodeBytes(data []byte) []int16 {
	out := make([]int16, 0, len(data)*2)
	pred := d.Pred
	idx := d.StepIndex
	for _, b := range data {
		for shift := 4; shift >= 0; shift -= 4 {
			code := int((b >> uint(shift)) & 0x0F)
			step := imaStepTable[idx]
			diff := step >> 3
			if code&1 != 0 {
				diff += step >> 2
			}
			if code&2 != 0 {
				diff += step >> 1
			}
			if code&4 != 0 {
				diff += step
			}
			if code&8 != 0 {
				pred -= diff
				if pred < -32768 {
					pred = -32768
				}
			} else {
				pred += diff
				if pred > 32767 {
					pred = 32767
				}
			}
			idx += imaIndexTable[code]
			if idx < 0 {
				idx = 0
			} else if idx > 88 {
				idx = 88
			}
			out = append(out, int16(pred))
		}
	}
	d.Pred = pred
	d.StepIndex = idx
	return out
}

func SamplesToPCM16LE(samples []int16) []byte {
	buf := make([]byte, len(samples)*2)
	for i, s := range samples {
		binary.LittleEndian.PutUint16(buf[i*2:], uint16(s))
	}
	return buf
}
