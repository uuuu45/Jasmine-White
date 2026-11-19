"""Twelve equal contour intervals with whole/half-unit labels and outward bounds."""
import math
from decimal import Decimal


def exact_levels(low,high,intervals=12):
    """Decimal endpoints avoid a fake -5e-17 level at a symmetric zero."""
    lo,hi=Decimal(str(low)),Decimal(str(high))
    return [float(lo+(hi-lo)*i/intervals) for i in range(intervals+1)]


def integer_scale(limits):
    low,high=map(float,limits)
    if not all(math.isfinite(v) for v in (low,high)) or low>=high:
        raise ValueError('色标范围必须是有限数值，且最小值小于最大值。')
    raw=max(.5,(high-low)/12)
    power=10**math.floor(math.log10(raw))
    symmetric=low<0<high and math.isclose(-low,high,rel_tol=1e-9,abs_tol=1e-10)
    for factor in (1,1.25,1.5,2,2.5,3,4,5,6,7.5,8,10,12.5,15,20):
        step=factor*power
        units=round(step*2)
        if step<raw-1e-10 or units<1 or not math.isclose(step*2,units,abs_tol=1e-9):continue
        start=-6*units if symmetric else math.floor(low*2/units+1e-10)*units
        stop=start+12*units
        if stop/2<high-1e-9:continue
        value=lambda n:n//2 if n%2==0 else n/2
        levels=[value(start+i*units) for i in range(13)]
        return dict(limits=[levels[0],levels[-1]],step=value(units),levels=levels,intervals=12)
    raise ValueError('无法生成色标，请检查范围。')


def normalize_ranges(ranges, unit_mode='physical'):
    if unit_mode == 'pixel':
        result = {}
        for name, values in ranges.items():
            low, high = map(float, values)
            if not all(math.isfinite(v) for v in (low, high)) or low >= high:
                raise ValueError('色标范围必须是有限数值，且最小值小于最大值。')
            result[name] = [low, high]
        return result
    return {name:integer_scale(values)['limits'] for name,values in ranges.items()}
