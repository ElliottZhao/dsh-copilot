//! Causal technical indicators. Every value at index i uses bars 0..=i only.

pub fn sma(values: &[f64], period: usize) -> Vec<Option<f64>> {
    let mut out = vec![None; values.len()];
    if period == 0 || values.len() < period { return out; }
    let mut sum = 0.0;
    for (i, value) in values.iter().enumerate() {
        sum += *value;
        if i >= period { sum -= values[i - period]; }
        if i + 1 >= period { out[i] = Some(sum / period as f64); }
    }
    out
}

pub fn ema(values: &[f64], period: usize) -> Vec<Option<f64>> {
    let mut out = vec![None; values.len()];
    if period == 0 || values.len() < period { return out; }
    let seed = values[..period].iter().sum::<f64>() / period as f64;
    out[period - 1] = Some(seed);
    let alpha = 2.0 / (period as f64 + 1.0);
    let mut previous = seed;
    for i in period..values.len() {
        previous = previous + alpha * (values[i] - previous);
        out[i] = Some(previous);
    }
    out
}

pub fn rsi(closes: &[f64], period: usize) -> Vec<Option<f64>> {
    let mut out = vec![None; closes.len()];
    if period == 0 || closes.len() <= period { return out; }
    let mut gains = 0.0;
    let mut losses = 0.0;
    for i in 1..=period {
        let change = closes[i] - closes[i - 1];
        if change > 0.0 { gains += change; } else { losses -= change; }
    }
    let mut avg_gain = gains / period as f64;
    let mut avg_loss = losses / period as f64;
    out[period] = Some(rsi_value(avg_gain, avg_loss));
    for i in period + 1..closes.len() {
        let change = closes[i] - closes[i - 1];
        let gain = if change > 0.0 { change } else { 0.0 };
        let loss = if change < 0.0 { -change } else { 0.0 };
        avg_gain = (avg_gain * (period - 1) as f64 + gain) / period as f64;
        avg_loss = (avg_loss * (period - 1) as f64 + loss) / period as f64;
        out[i] = Some(rsi_value(avg_gain, avg_loss));
    }
    out
}

fn rsi_value(avg_gain: f64, avg_loss: f64) -> f64 {
    if avg_loss == 0.0 {
        if avg_gain == 0.0 { 50.0 } else { 100.0 }
    } else {
        100.0 - 100.0 / (1.0 + avg_gain / avg_loss)
    }
}

pub fn atr(highs: &[f64], lows: &[f64], closes: &[f64], period: usize) -> Vec<Option<f64>> {
    let mut out = vec![None; closes.len()];
    if period == 0 || closes.len() <= period { return out; }
    let mut trs = Vec::with_capacity(closes.len() - 1);
    for i in 1..closes.len() {
        let tr = (highs[i] - lows[i])
            .max((highs[i] - closes[i - 1]).abs())
            .max((lows[i] - closes[i - 1]).abs());
        trs.push(tr);
    }
    let mut atr_value = trs[..period].iter().sum::<f64>() / period as f64;
    out[period] = Some(atr_value);
    for i in period + 1..closes.len() {
        let tr = trs[i - 1];
        atr_value = (atr_value * (period - 1) as f64 + tr) / period as f64;
        out[i] = Some(atr_value);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn sma_has_expected_warmup_and_values() {
        let out = sma(&[1.0, 2.0, 3.0, 4.0], 3);
        assert_eq!(out[0], None);
        assert_eq!(out[1], None);
        assert!((out[2].unwrap() - 2.0).abs() < 1e-12);
        assert!((out[3].unwrap() - 3.0).abs() < 1e-12);
    }
    #[test]
    fn rsi_is_bounded_and_degenerate_cases_are_explicit() {
        let falling: Vec<f64> = (0..20).map(|i| 100.0 - i as f64).collect();
        let out = rsi(&falling, 5);
        assert_eq!(out[5], Some(0.0));
        let flat = vec![10.0; 20];
        assert_eq!(rsi(&flat, 5)[10], Some(50.0));
    }
    #[test]
    fn atr_starts_after_full_period() {
        let highs = vec![10.0; 10];
        let lows = vec![9.0; 10];
        let closes = vec![9.5; 10];
        let out = atr(&highs, &lows, &closes, 3);
        assert_eq!(out[2], None);
        assert_eq!(out[3], Some(1.0));
    }
}
