import { GROUP_L } from '@crypto/math/constants'
import {
    type Fe,
    fe,
    feAdd,
    feCopy,
    feFromBigInt,
    feFromBytes,
    feMul,
    fePack,
    feSub
} from '@crypto/math/fe'

const FE_A24: Fe = feFromBigInt(121665n)
const GROUP_L_BITS = GROUP_L.toString(2)

// Pre-allocated temporaries for the ladder (safe: JS is single-threaded)
const _x1 = fe()
const _sum = fe()
const _diff = fe()
const _da = fe()
const _cb = fe()
const _aa = fe()
const _bb = fe()
const _e = fe()
const _packed = new Uint8Array(32)

function isZero(value: Fe): boolean {
    fePack(_packed, value)
    for (let index = 0; index < _packed.length; index += 1) {
        if (_packed[index] !== 0) return false
    }
    return true
}

/**
 * Whether the curve25519 u-coordinate is a point of the prime-order subgroup.
 * Runs the x-only ladder with the group order `L`: only a point whose order
 * divides `L` lands on the point at infinity. Points on the twist never do,
 * since `L` shares no factor with the twist order. Variable time, so it is for
 * public keys only.
 */
export function isPrimeOrderMontgomeryPoint(u: Uint8Array): boolean {
    feFromBytes(_x1, u)
    // the ladder formulas do not hold for u = 0, which has order 2
    if (isZero(_x1)) return false

    let x2 = feFromBigInt(1n)
    let z2 = fe()
    let x3 = fe()
    let z3 = feFromBigInt(1n)
    feCopy(x3, _x1)

    for (let index = 0; index < GROUP_L_BITS.length; index += 1) {
        const swap = GROUP_L_BITS[index] === '1'
        if (swap) {
            ;[x2, x3] = [x3, x2]
            ;[z2, z3] = [z3, z2]
        }
        feAdd(_sum, x2, z2)
        feSub(_diff, x2, z2)
        feAdd(_cb, x3, z3)
        feSub(_da, x3, z3)
        feMul(_da, _da, _sum)
        feMul(_cb, _cb, _diff)
        feMul(_aa, _sum, _sum)
        feMul(_bb, _diff, _diff)

        feAdd(_sum, _da, _cb)
        feSub(_diff, _da, _cb)
        feMul(x3, _sum, _sum)
        feMul(z3, _diff, _diff)
        feMul(z3, z3, _x1)

        feMul(x2, _aa, _bb)
        feSub(_e, _aa, _bb)
        feMul(z2, _e, FE_A24)
        feAdd(z2, z2, _aa)
        feMul(z2, z2, _e)
        if (swap) {
            ;[x2, x3] = [x3, x2]
            ;[z2, z3] = [z3, z2]
        }
    }
    return isZero(z2)
}
