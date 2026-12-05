///////////////////////////////////////////////////////////////////////////////
//
//  Copyright 2025-2026 Akagi Engineering <admin@akagi.dev>
//
//  Licensed under the Apache License, Version 2.0 (the "License");
//  you may not use this file except in compliance with the License.
//  You may obtain a copy of the License at
//
//      http://www.apache.org/licenses/LICENSE-2.0
//
//  Unless required by applicable law or agreed to in writing, software
//  distributed under the License is distributed on an "AS IS" BASIS,
//  WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
//  See the License for the specific language governing permissions and
//  limitations under the License.
//
///////////////////////////////////////////////////////////////////////////////
use rohi_config::FieldError;
use rohi_config::{Value, ValueKind};

/// Unit of a numeric field, a compact code instead of text.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Unit {
    /// Unitless.
    None,
    /// Milliseconds.
    Ms,
    /// Seconds.
    S,
    /// Hertz.
    Hz,
    /// Decibel-milliwatts.
    Dbm,
    /// Bytes.
    Bytes,
    /// Percent.
    Percent,
    /// Degrees of an angle.
    Degrees,
    /// Meters.
    Meters,
    /// Degrees Celsius.
    Celsius,
    /// Pascals.
    Pascal,
    /// Parts per million.
    Ppm,
    /// Parts per billion.
    Ppb,
    /// Decibels.
    Decibels,
    /// Micrograms per cubic meter.
    MicrogramsPerCubicMeter,
    /// Microsieverts per hour.
    MicrosievertsPerHour,
    /// Ohms.
    Ohms,
}

/// One named value of an enum.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct EnumVariant {
    /// The number carried by [`Value::Enum`]. Stable: only ever added.
    pub value: u32,
    /// Stable machine-readable name.
    pub name: &'static str,
}

impl EnumVariant {
    /// A variant.
    pub const fn new(value: u32, name: &'static str) -> Self {
        Self { value, name }
    }
}

/// The variants of an enum, referenced by [`FieldDescriptor::enum_id`].
///
/// Variants are not part of the field: a section, service or action lists
/// its enums once (see [`crate::Config::ENUMS`], [`crate::Status::ENUMS`] and
/// [`crate::ActionDescriptor::enums`]) as
/// `EnumDescriptor::new(id, &[EnumVariant::new(value, "name"), ..])`, and
/// fields that are no enums carry nothing. A checked value must be one of the
/// variants. A config section has at most three enums
/// ([`MAX_ENUMS`](crate::MAX_ENUMS)), a service or action at most one
/// ([`MAX_SERVICE_ENUMS`](crate::MAX_SERVICE_ENUMS)), constraints of the compact
/// control protocol.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct EnumDescriptor {
    /// Non-zero, unique within the section, service or action.
    pub id: u32,
    /// The named values.
    pub variants: &'static [EnumVariant],
}

impl EnumDescriptor {
    /// An enum with the given variants.
    pub const fn new(id: u32, variants: &'static [EnumVariant]) -> Self {
        Self { id, variants }
    }

    /// Whether `value` is a variant.
    pub fn contains(&self, value: u32) -> bool {
        self.variants.iter().any(|variant| variant.value == value)
    }

    /// The name of `value`.
    pub fn name_of(&self, value: u32) -> Option<&'static str> {
        self.variants
            .iter()
            .find(|variant| variant.value == value)
            .map(|variant| variant.name)
    }

    /// The value named `name`.
    pub fn value_of(&self, name: &str) -> Option<u32> {
        self.variants
            .iter()
            .find(|variant| variant.name == name)
            .map(|variant| variant.value)
    }
}

/// Whether `value` is a variant of the enum `id` in `enums`.
pub(crate) fn enum_allows(enums: &[EnumDescriptor], id: u32, value: u32) -> bool {
    enums
        .iter()
        .find(|descriptor| descriptor.id == id)
        .is_some_and(|descriptor| descriptor.contains(value))
}

/// A fixed-size bitset field over a catalog.
///
/// Bit `i` is `byte[i / 8]` bit `i % 8`, least significant first. All zero
/// bytes select nothing and all `0xFF` bytes select every current catalog
/// entry (a dynamic "all", not a snapshot). The entries and their stable bit
/// indices are listed by a read-only paged action whose records carry
/// `bit_index` (field 1, [`ValueKind::U64`]) and `name` (field 2,
/// [`ValueKind::String`]); a generic client turns names into the bytes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SelectionDescriptor {
    /// Size of the bitset, in bytes.
    pub size_bytes: u32,
    /// Service that owns the catalog action.
    pub catalog_service_id: u32,
    /// Id of the catalog action.
    pub catalog_action_id: u32,
}

/// Static description of one field of a config section, a service or an
/// action, declared once as a `const`:
///
/// ```
/// use rohi_service::{FieldDescriptor, Unit, ValueKind};
///
/// const RSSI: FieldDescriptor = FieldDescriptor::new(2, "rssi", ValueKind::I64).unit(Unit::Dbm);
/// assert_eq!(RSSI.name, "rssi");
/// ```
///
/// The [`Unit`] is a code, not text, and there is no description: the
/// documentation belongs to the rustdoc and the book, not to every response
/// of the firmware. Ids are stable and only ever added; nested fields use
/// dotted names (`bmx280.temperature`). An enum field refers to the
/// [`EnumDescriptor`] of its table with [`with_enum`](Self::with_enum): an
/// enum field must refer to an enum of its table and no other field may.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FieldDescriptor {
    /// Stable within the section or service: only ever added, never reused.
    pub id: u32,
    /// Stable name; nested fields use dotted paths (`tls.enabled`).
    pub name: &'static str,
    /// Type of the value.
    pub kind: ValueKind,
    /// Unit of the value.
    pub unit: Unit,
    /// The [`EnumDescriptor`] of an [`ValueKind::Enum`] field; 0 otherwise.
    pub enum_id: u32,
    /// The catalog of a bitset [`ValueKind::Bytes`] field, see
    /// [`SelectionDescriptor`].
    pub selection: Option<SelectionDescriptor>,
}

impl FieldDescriptor {
    /// A unitless field that is no enum.
    pub const fn new(id: u32, name: &'static str, kind: ValueKind) -> Self {
        Self {
            id,
            name,
            kind,
            unit: Unit::None,
            enum_id: 0,
            selection: None,
        }
    }

    /// Sets the unit.
    pub const fn unit(mut self, unit: Unit) -> Self {
        self.unit = unit;
        self
    }

    /// Sets the enum of an [`ValueKind::Enum`] field.
    pub const fn with_enum(mut self, enum_id: u32) -> Self {
        self.enum_id = enum_id;
        self
    }

    /// Whether `value` has the kind of the field and, for a bitset, exactly
    /// its size.
    pub fn admits(&self, value: &Value) -> bool {
        if !self.kind.admits(value) {
            return false;
        }
        match (self.selection, value) {
            (Some(selection), Value::Bytes(bytes)) => bytes.len() == selection.size_bytes as usize,
            _ => true,
        }
    }

    /// Declares the field a bitset of `size_bytes` bytes over the entries of
    /// the catalog action `catalog_action_id` of the service
    /// `catalog_service_id`.
    pub const fn with_selection(
        mut self,
        size_bytes: u32,
        catalog_service_id: u32,
        catalog_action_id: u32,
    ) -> Self {
        self.selection = Some(SelectionDescriptor {
            size_bytes,
            catalog_service_id,
            catalog_action_id,
        });
        self
    }
}

/// Inclusive bounds of a numeric field, in the type of the field. They are
/// checked by the device and never sent to clients; integers are never
/// converted to floating point to be compared.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Bounds {
    /// For [`ValueKind::I64`].
    I64(i64, i64),
    /// For [`ValueKind::U64`].
    U64(u64, u64),
    /// For [`ValueKind::F32`]; `NaN` is never within the bounds.
    F32(f32, f32),
}

impl Bounds {
    /// Whether `value` is of the bounded kind and within the bounds.
    pub fn contains(&self, value: &Value) -> bool {
        match (*self, value) {
            (Self::I64(min, max), Value::I64(value)) => (min..=max).contains(value),
            (Self::U64(min, max), Value::U64(value)) => (min..=max).contains(value),
            (Self::F32(min, max), Value::F32(value)) => (min..=max).contains(value),
            _ => false,
        }
    }
}

/// A [`FieldDescriptor`] extended with the config-only attributes.
///
/// A field is **writable** unless marked [`read_only`](Self::read_only), and
/// **required** unless marked [`optional`](Self::optional): an optional field
/// may have no value (its default is none), distinct from an empty string or
/// zero. A [`secret`](Self::secret) field is write-only: a read reports it as
/// set, never its value. [`Bounds`] are checked by the device and not sent to
/// clients; the schema expresses only simple constraints (kind, enum
/// variants, numeric range), everything else stays in the typed
/// [`crate::Config::validate`], which remains authoritative.
///
/// ```
/// use rohi_service::{Bounds, ConfigField, Unit, ValueKind};
///
/// const INTERVAL: ConfigField = ConfigField::new(3, "interval_s", ValueKind::U64)
///     .unit(Unit::S)
///     .bounds(Bounds::U64(10, 86_400));
/// assert!(INTERVAL.writable);
/// ```
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ConfigField {
    /// Common description.
    pub field: FieldDescriptor,
    /// Whether clients may change the field.
    pub writable: bool,
    /// Write-only: never returned, only reported as set.
    pub secret: bool,
    /// May be unset; unset is distinct from an empty string or zero.
    pub optional: bool,
    /// Inclusive bounds of a numeric field.
    pub bounds: Option<Bounds>,
}

impl ConfigField {
    /// A required, writable, non-secret field.
    pub const fn new(id: u32, name: &'static str, kind: ValueKind) -> Self {
        Self::from_descriptor(FieldDescriptor::new(id, name, kind))
    }

    /// A required, writable, non-secret field with the given description.
    pub const fn from_descriptor(field: FieldDescriptor) -> Self {
        Self {
            field,
            writable: true,
            secret: false,
            optional: false,
            bounds: None,
        }
    }

    /// Sets the unit.
    pub const fn unit(mut self, unit: Unit) -> Self {
        self.field = self.field.unit(unit);
        self
    }

    /// Sets the enum of an enum field.
    pub const fn with_enum(mut self, enum_id: u32) -> Self {
        self.field = self.field.with_enum(enum_id);
        self
    }

    /// Bounds a numeric field, inclusive.
    pub const fn bounds(mut self, bounds: Bounds) -> Self {
        self.bounds = Some(bounds);
        self
    }

    /// Marks the field as optional.
    pub const fn optional(mut self) -> Self {
        self.optional = true;
        self
    }

    /// Marks the field as a write-only secret.
    pub const fn secret(mut self) -> Self {
        self.secret = true;
        self
    }

    /// Marks the field as not changeable by clients.
    pub const fn read_only(mut self) -> Self {
        self.writable = false;
        self
    }

    /// Checks what the schema can express: the kind, the enum variants in
    /// `enums` and the bounds. Cross-field and domain rules belong to the
    /// typed section.
    pub fn check(&self, value: &Value, enums: &[EnumDescriptor]) -> Result<(), FieldError> {
        if !self.field.admits(value) {
            return Err(FieldError::WrongKind);
        }
        if let Value::Enum(variant) = value
            && !enum_allows(enums, self.field.enum_id, *variant)
        {
            return Err(FieldError::OutOfRange);
        }
        if let Some(bounds) = &self.bounds
            && !bounds.contains(value)
        {
            return Err(FieldError::OutOfRange);
        }
        Ok(())
    }
}
