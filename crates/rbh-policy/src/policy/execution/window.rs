use chrono::{DateTime, Datelike, NaiveTime, Utc};
use chrono_tz::Tz;
use serde::Deserialize;
use serde_json::Value;

use crate::{PolicyError, policy::invalid};

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Window {
    timezone: Tz,
    weekly: Vec<WindowEntry>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct WindowEntry {
    days: Vec<Day>,
    start: NaiveTime,
    end: NaiveTime,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Day {
    Mon,
    Tue,
    Wed,
    Thu,
    Fri,
    Sat,
    Sun,
}

impl Window {
    pub(crate) fn parse(value: &Value) -> Result<Self, PolicyError> {
        let window: Self = serde_json::from_value(value.clone())
            .map_err(|error| invalid(format!("execution admissionWindow: {error}")))?;
        if window
            .weekly
            .iter()
            .any(|entry| entry.days.is_empty() || entry.start == entry.end)
        {
            return Err(invalid(
                "admissionWindow intervals require days and distinct start/end times",
            ));
        }
        Ok(window)
    }

    pub(crate) fn contains(&self, now: DateTime<Utc>) -> bool {
        let local = now.with_timezone(&self.timezone);
        let today = local.weekday().num_days_from_monday();
        let previous_day = (today + 6) % 7;
        let time = local.time();
        self.weekly.iter().any(|slot| {
            let on = |day| slot.days.iter().any(|value| *value as u32 == day);
            if slot.start < slot.end {
                on(today) && slot.start <= time && time < slot.end
            } else {
                (on(today) && time >= slot.start) || (on(previous_day) && time < slot.end)
            }
        })
    }
}

pub(crate) fn window_open(window: Option<&Window>, now: DateTime<Utc>) -> bool {
    window.is_none_or(|window| window.contains(now))
}

pub(crate) fn window_check(window: Option<Window>) -> impl Fn() -> bool + Send + use<> {
    move || window_open(window.as_ref(), Utc::now())
}
