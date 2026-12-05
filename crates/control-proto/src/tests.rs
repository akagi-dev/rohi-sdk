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

use heapless::Vec;
use micropb::MessageEncode;

use crate::control::*;
use crate::{DecodeError, EncodeError, PROTOCOL_VERSION, decode, encode, limits};

fn bytes<const N: usize>(data: &[u8]) -> Vec<u8, N> {
    Vec::from_slice(data).unwrap()
}

#[test]
fn the_request_fits_the_limit_in_the_worst_case() {
    assert!(Request::MAX_SIZE.unwrap() <= limits::MAX_REQUEST_LEN);
}

#[test]
fn protocol_version_is_two() {
    assert_eq!(PROTOCOL_VERSION, 2);
}

#[test]
fn ohms_unit_round_trips_with_stable_wire_value() {
    let field = FieldDescriptor {
        unit: Unit::Ohms,
        ..Default::default()
    };
    let mut buf = [0u8; 16];
    let len = encode(&field, &mut buf).unwrap();
    assert_eq!(&buf[..len], &[0x20, 0x10]);
    let decoded: FieldDescriptor = decode(&buf[..len]).unwrap();
    assert_eq!(decoded.unit, Unit::Ohms);
}

#[test]
fn stream_envelope_fields_match_the_wire_schema() {
    let read = Request {
        protocol_version: PROTOCOL_VERSION,
        request_id: 7,
        request: Some(Request_::Request::ReadStream(ReadStreamRequest::default())),
    };
    let close = Request {
        request: Some(Request_::Request::CloseStream(CloseStreamRequest::default())),
        ..read.clone()
    };
    let mut buf = [0u8; 16];
    let len = encode(&read, &mut buf).unwrap();
    assert_eq!(&buf[..len], &[0x08, 0x02, 0x10, 0x07, 0xba, 0x01, 0x00]);
    let len = encode(&close, &mut buf).unwrap();
    assert_eq!(&buf[..len], &[0x08, 0x02, 0x10, 0x07, 0xc2, 0x01, 0x00]);

    let read = Response {
        protocol_version: PROTOCOL_VERSION,
        request_id: 7,
        response: Some(Response_::Response::ReadStream(
            ReadStreamResponse::default(),
        )),
    };
    let close = Response {
        response: Some(Response_::Response::CloseStream(
            CloseStreamResponse::default(),
        )),
        ..read.clone()
    };
    let action_stream = Response {
        response: Some(Response_::Response::ActionStream(StreamInfo::default())),
        ..read.clone()
    };
    let len = encode(&read, &mut buf).unwrap();
    assert_eq!(&buf[..len], &[0x08, 0x02, 0x10, 0x07, 0xba, 0x01, 0x00]);
    let len = encode(&close, &mut buf).unwrap();
    assert_eq!(&buf[..len], &[0x08, 0x02, 0x10, 0x07, 0xc2, 0x01, 0x00]);
    let len = encode(&action_stream, &mut buf).unwrap();
    assert_eq!(&buf[..len], &[0x08, 0x02, 0x10, 0x07, 0xca, 0x01, 0x00]);
}

#[test]
fn action_access_round_trips() {
    for access in [
        ActionAccess::Read,
        ActionAccess::Mutate,
        ActionAccess::Provision,
    ] {
        let info = ActionInfo {
            access,
            ..Default::default()
        };
        let mut buf = [0u8; 16];
        let len = encode(&info, &mut buf).unwrap();
        let decoded: ActionInfo = decode(&buf[..len]).unwrap();
        assert!(decoded.access == access);
    }
    // The field is number 4 and the values are 1..=3.
    let info = ActionInfo {
        access: ActionAccess::Mutate,
        ..Default::default()
    };
    let mut buf = [0u8; 16];
    let len = encode(&info, &mut buf).unwrap();
    assert_eq!(&buf[..len], &[0x20, 0x02]);
}

#[test]
fn get_info_request_golden_bytes() {
    let request = Request {
        protocol_version: PROTOCOL_VERSION,
        request_id: 7,
        request: Some(Request_::Request::GetInfo(GetInfoRequest::default())),
    };
    let mut buf = [0u8; 16];
    let len = encode(&request, &mut buf).unwrap();
    // field 1 varint 1, field 2 varint 7, field 10 empty message.
    assert_eq!(&buf[..len], &[0x08, 0x02, 0x10, 0x07, 0x52, 0x00]);

    let decoded: Request = decode(&buf[..len]).unwrap();
    assert!(decoded == request);
}

#[test]
fn error_response_golden_bytes() {
    let response = Response {
        protocol_version: PROTOCOL_VERSION,
        request_id: 300,
        response: Some(Response_::Response::Error(Error {
            code: ErrorCode::NotSupported,
            ..Default::default()
        })),
    };
    let mut buf = [0u8; 16];
    let len = encode(&response, &mut buf).unwrap();
    // field 9 (error) holds field 1 = 3.
    assert_eq!(
        &buf[..len],
        &[0x08, 0x02, 0x10, 0xac, 0x02, 0x4a, 0x02, 0x08, 0x03]
    );
    assert_eq!(decode::<Response>(&buf[..len]).unwrap(), response);
}

#[test]
fn unknown_fields_are_skipped() {
    // protocol_version = 1, request_id = 5, unknown field 99 (varint), get_info.
    let wire = [0x08, 0x02, 0x10, 0x05, 0x98, 0x06, 0x2a, 0x52, 0x00];
    let request: Request = decode(&wire).unwrap();
    assert_eq!(request.request_id, 5);
    assert!(matches!(
        request.request,
        Some(Request_::Request::GetInfo(_))
    ));
}

#[test]
fn unknown_request_decodes_without_a_variant() {
    // A request type from a future protocol revision: field 99 message.
    let wire = [0x08, 0x02, 0x10, 0x09, 0x9a, 0x06, 0x00];
    let request: Request = decode(&wire).unwrap();
    assert_eq!(request.request_id, 9);
    assert!(request.request.is_none());
}

#[test]
fn unknown_enum_values_are_preserved() {
    let wire = [0x08, 0x02, 0x10, 0x01, 0x4a, 0x02, 0x08, 0x7f];
    let response: Response = decode(&wire).unwrap();
    let Some(Response_::Response::Error(error)) = response.response else {
        panic!("not an error");
    };
    assert_eq!(error.code, ErrorCode(0x7f));
}

#[test]
fn truncated_message_is_malformed() {
    assert_eq!(
        decode::<Request>(&[0x08, 0x02, 0x10]).err(),
        Some(DecodeError::Malformed)
    );
    assert_eq!(
        decode::<Request>(&[0x52, 0x05, 0x00]).err(),
        Some(DecodeError::Malformed)
    );
}

#[test]
fn encoding_into_a_short_buffer_fails() {
    let request = Request {
        protocol_version: PROTOCOL_VERSION,
        request_id: 7,
        request: Some(Request_::Request::GetInfo(GetInfoRequest::default())),
    };
    let mut buf = [0u8; 5];
    assert_eq!(encode(&request, &mut buf), Err(EncodeError::BufferTooSmall));
}

fn text<const N: usize>(value: &str) -> heapless::String<N> {
    value.try_into().unwrap()
}

fn string_field(id: u32, value: &str) -> FieldValue {
    FieldValue {
        field_id: id,
        value: Some(FieldValue_::Value::StringValue(text(value))),
    }
}

fn number_field(id: u32, value: FieldValue_::Value) -> FieldValue {
    FieldValue {
        field_id: id,
        value: Some(value),
    }
}

#[test]
fn patch_request_round_trips_and_keeps_values_out_of_debug() {
    let mut mutations = Vec::new();
    mutations
        .push(ConfigMutation {
            field_id: 2,
            operation: Some(ConfigMutation_::Operation::StringValue(text(
                "hunter2hunter2",
            ))),
        })
        .ok()
        .unwrap();
    mutations
        .push(ConfigMutation {
            field_id: 3,
            operation: Some(ConfigMutation_::Operation::Clear(Empty {})),
        })
        .ok()
        .unwrap();
    let patch = PatchConfigSectionRequest {
        section_id: 1,
        mutations,
        dry_run: true,
    };
    let request = Request {
        protocol_version: PROTOCOL_VERSION,
        request_id: 1,
        request: Some(Request_::Request::PatchConfigSection(patch)),
    };
    let mut buf = [0u8; limits::MAX_REQUEST_LEN];
    let len = encode(&request, &mut buf).unwrap();
    assert!(decode::<Request>(&buf[..len]).unwrap() == request);

    let Some(Request_::Request::PatchConfigSection(patch)) = &request.request else {
        unreachable!()
    };
    let debug = std::format!("{:?}", patch.mutations[0]);
    assert!(!debug.contains("hunter2"), "{debug}");
    assert!(debug.contains("redacted"), "{debug}");
}

#[test]
fn clear_is_distinct_from_an_empty_value() {
    let clear = ConfigMutation {
        field_id: 1,
        operation: Some(ConfigMutation_::Operation::Clear(Empty {})),
    };
    let empty = ConfigMutation {
        field_id: 1,
        operation: Some(ConfigMutation_::Operation::StringValue(text(""))),
    };
    let mut a = [0u8; 16];
    let mut b = [0u8; 16];
    let la = encode(&clear, &mut a).unwrap();
    let lb = encode(&empty, &mut b).unwrap();
    assert_ne!(&a[..la], &b[..lb]);
    assert!(matches!(
        decode::<ConfigMutation>(&a[..la]).unwrap().operation,
        Some(ConfigMutation_::Operation::Clear(_))
    ));
}

#[test]
fn none_clear_and_values_are_three_distinct_operations() {
    let operation = |operation| ConfigMutation {
        field_id: 1,
        operation: Some(operation),
    };
    let none = operation(ConfigMutation_::Operation::None(Empty {}));
    let clear = operation(ConfigMutation_::Operation::Clear(Empty {}));
    let empty = operation(ConfigMutation_::Operation::StringValue(text("")));
    let mut wires = [[0u8; 16]; 3];
    let mut lengths = [0; 3];
    for (index, message) in [&none, &clear, &empty].into_iter().enumerate() {
        lengths[index] = encode(message, &mut wires[index]).unwrap();
    }
    assert_ne!(&wires[0][..lengths[0]], &wires[1][..lengths[1]]);
    assert_ne!(&wires[0][..lengths[0]], &wires[2][..lengths[2]]);
    assert_ne!(&wires[1][..lengths[1]], &wires[2][..lengths[2]]);
    assert!(matches!(
        decode::<ConfigMutation>(&wires[0][..lengths[0]])
            .unwrap()
            .operation,
        Some(ConfigMutation_::Operation::None(_))
    ));
    assert!(std::format!("{none:?}").contains("none"));
}

#[test]
fn oversized_value_is_rejected_with_capacity() {
    // string_value (field 6) of 65 bytes in a request and in a response.
    let mut wire = [b'a'; 67];
    wire[0] = 0x32;
    wire[1] = 65;
    assert_eq!(
        decode::<ActionArg>(&wire).err(),
        Some(DecodeError::Capacity)
    );
    wire[1] = 64;
    assert!(decode::<ActionArg>(&wire[..66]).is_ok());
    wire[1] = 65;
    assert_eq!(
        decode::<FieldValue>(&wire[..67]).err(),
        Some(DecodeError::Capacity)
    );
    wire[1] = 64;
    assert!(decode::<FieldValue>(&wire[..66]).is_ok());
}

#[test]
fn floats_are_single_precision_on_the_wire() {
    let field = number_field(1, FieldValue_::Value::F32Value(1.5));
    let mut buf = [0u8; 16];
    let len = encode(&field, &mut buf).unwrap();
    // field 1 = 1, field 5 (fixed32) = 1.5f32.
    assert_eq!(&buf[..len], &[0x08, 0x01, 0x2d, 0x00, 0x00, 0xc0, 0x3f]);
}

fn full_field(id: u32) -> FieldDescriptor {
    FieldDescriptor {
        id,
        name: text(&"n".repeat(limits::MAX_NAME_LEN)),
        kind: ValueKind::Enum,
        unit: Unit::MicrosievertsPerHour,
        enum_id: u32::MAX,
    }
}

fn full_selections() -> Vec<SelectionDescriptor, { limits::MAX_SELECTIONS }> {
    let mut selections = Vec::new();
    for _ in 0..limits::MAX_SELECTIONS {
        selections
            .push(SelectionDescriptor {
                id: u8::MAX,
                size_bytes: u32::MAX,
                catalog_service_id: u32::MAX,
                catalog_action_id: u32::MAX,
            })
            .ok()
            .unwrap();
    }
    selections
}

fn full_enum() -> EnumDescriptor {
    let mut variants = Vec::new();
    for value in 0..limits::MAX_ENUM_VARIANTS {
        variants
            .push(EnumVariant {
                value: u32::MAX - value as u32,
                name: text(&"v".repeat(limits::MAX_VARIANT_NAME_LEN)),
            })
            .ok()
            .unwrap();
    }
    EnumDescriptor {
        id: u32::MAX,
        variants,
    }
}

fn full_enums<const N: usize>() -> Vec<EnumDescriptor, N> {
    let mut enums = Vec::new();
    for _ in 0..N {
        enums.push(full_enum()).ok().unwrap();
    }
    enums
}

fn round_trip(response: Response) -> usize {
    let mut buf = [0u8; limits::MAX_RESPONSE_LEN];
    let len = encode(&response, &mut buf).unwrap();
    assert!(decode::<Response>(&buf[..len]).unwrap() == response);
    len
}

fn response(response: Response_::Response) -> Response {
    Response {
        protocol_version: PROTOCOL_VERSION,
        request_id: u32::MAX,
        response: Some(response),
    }
}

#[test]
fn full_config_schema_fits_the_response_limit() {
    let mut fields = Vec::new();
    for id in 0..limits::MAX_CONFIG_FIELDS {
        let mut field = ConfigFieldDescriptor {
            writable: true,
            secret: true,
            optional: true,
            ..Default::default()
        };
        field.set_field(full_field(u32::MAX - id as u32));
        fields.push(field).ok().unwrap();
    }
    let mut schema = GetConfigSchemaResponse {
        fields,
        enums: full_enums(),
        ..Default::default()
    };
    schema.set_section(ConfigSectionInfo {
        id: u64::MAX,
        name: text(&"s".repeat(limits::MAX_NAME_LEN)),
        version: u32::MAX,
    });
    round_trip(response(Response_::Response::GetConfigSchema(schema)));
}

#[test]
fn full_service_schema_fits_the_response_limit() {
    let mut fields = Vec::new();
    for id in 0..limits::MAX_SCHEMA_FIELDS {
        fields.push(full_field(u32::MAX - id as u32)).ok().unwrap();
    }
    let mut issues = Vec::new();
    for code in 0..limits::MAX_ISSUE_DESCRIPTORS {
        issues
            .push(IssueDescriptor {
                code: u32::MAX - code as u32,
                name: text(&"i".repeat(limits::MAX_NAME_LEN)),
            })
            .ok()
            .unwrap();
    }
    round_trip(response(Response_::Response::GetServiceSchema(
        GetServiceSchemaResponse {
            service_id: u32::MAX,
            name: text(&"s".repeat(limits::MAX_NAME_LEN)),
            version: u32::MAX,
            fields,
            enums: full_enums(),
            issues,
        },
    )));
}

#[test]
fn full_service_status_fits_the_response_limit() {
    let mut fields = Vec::new();
    for id in 0..limits::MAX_STATUS_FIELDS {
        fields
            .push(string_field(
                u32::MAX - id as u32,
                &"x".repeat(limits::MAX_FIELD_VALUE_LEN),
            ))
            .ok()
            .unwrap();
    }
    let mut issues = Vec::new();
    for code in 0..limits::MAX_ISSUES {
        issues
            .push(ServiceIssue {
                code: u32::MAX - code as u32,
                severity: IssueSeverity::Critical,
                age_ms: u32::MAX,
            })
            .ok()
            .unwrap();
    }
    round_trip(response(Response_::Response::GetServiceStatus(
        GetServiceStatusResponse {
            service_id: u32::MAX,
            revision: u32::MAX,
            fields,
            issues,
        },
    )));
}

#[test]
fn services_summary_with_every_service_fits_the_response_limit() {
    let mut services = Vec::new();
    for _ in 0..limits::MAX_SERVICES {
        services
            .push(ServiceStatusSummary {
                service_id: u32::MAX,
                name: text(&"s".repeat(limits::MAX_NAME_LEN)),
                version: u32::MAX,
                health: ServiceHealth::Error,
                revision: u32::MAX,
            })
            .ok()
            .unwrap();
    }
    round_trip(response(Response_::Response::GetServicesStatus(
        GetServicesStatusResponse {
            uptime_ms: u64::MAX,
            health: DeviceHealth::Error,
            services,
        },
    )));
}

#[test]
fn every_action_listed_fits_the_response_limit() {
    let mut actions = Vec::new();
    for _ in 0..limits::MAX_ACTIONS {
        actions
            .push(ActionInfo {
                service_id: u32::MAX,
                id: u32::MAX,
                name: text(&"a".repeat(limits::MAX_NAME_LEN)),
                access: ActionAccess::Provision,
                secret_args: true,
                result_format: ResultFormat::Records,
                service: text(&"s".repeat(limits::MAX_NAME_LEN)),
            })
            .ok()
            .unwrap();
    }
    round_trip(response(Response_::Response::ListActions(
        ListActionsResponse {
            actions,
            total: u32::MAX,
        },
    )));
}

#[test]
fn a_full_action_schema_fits_the_response_limit() {
    let mut args = Vec::new();
    for id in 0..limits::MAX_ACTION_ARGS {
        args.push(full_field(id as u32)).ok().unwrap();
    }
    let mut results = Vec::new();
    for id in 0..limits::MAX_RECORD_FIELDS {
        results.push(full_field(id as u32)).ok().unwrap();
    }
    let mut schema = GetActionSchemaResponse {
        args,
        results,
        enums: full_enums(),
        selections: full_selections(),
        ..Default::default()
    };
    schema.set_action(ActionInfo {
        service_id: u32::MAX,
        id: u32::MAX,
        name: text(&"a".repeat(limits::MAX_NAME_LEN)),
        access: ActionAccess::Provision,
        secret_args: true,
        result_format: ResultFormat::Records,
        service: text(&"s".repeat(limits::MAX_NAME_LEN)),
    });
    round_trip(response(Response_::Response::GetActionSchema(schema)));
}

#[test]
fn list_config_sections_request_golden_bytes() {
    let request = Request {
        protocol_version: PROTOCOL_VERSION,
        request_id: 7,
        request: Some(Request_::Request::ListConfigSections(
            ListConfigSectionsRequest::default(),
        )),
    };
    let mut buf = [0u8; 16];
    let len = encode(&request, &mut buf).unwrap();
    // field 11, length-delimited and empty.
    assert_eq!(&buf[..len], &[0x08, 0x02, 0x10, 0x07, 0x5a, 0x00]);
}

#[test]
fn invoke_action_round_trips_and_keeps_arguments_out_of_debug() {
    let mut args = Vec::new();
    args.push(ActionArg {
        field_id: 1,
        value: Some(ActionArg_::Value::BytesValue(bytes(&[0x5a; 32]))),
    })
    .ok()
    .unwrap();
    let invoke = InvokeActionRequest {
        service_id: 3,
        action_id: 1,
        args,
    };
    let debug = std::format!("{invoke:?}");
    assert!(!debug.contains("90") && !debug.contains("5a"), "{debug}");
    let request = Request {
        protocol_version: PROTOCOL_VERSION,
        request_id: 1,
        request: Some(Request_::Request::InvokeAction(invoke)),
    };
    let mut buf = [0u8; limits::MAX_REQUEST_LEN];
    let len = encode(&request, &mut buf).unwrap();
    assert!(decode::<Request>(&buf[..len]).unwrap() == request);
}

#[test]
fn a_full_action_result_fits_the_response_limit_with_typical_values() {
    // Scan results: SSID (32 bytes), rssi, channel, security.
    let mut records = Vec::new();
    for _ in 0..limits::MAX_RECORDS {
        let mut fields = Vec::new();
        for field in [
            string_field(1, &"s".repeat(32)),
            number_field(2, FieldValue_::Value::I64Value(-60)),
            number_field(3, FieldValue_::Value::U64Value(11)),
            number_field(4, FieldValue_::Value::EnumValue(3)),
        ] {
            fields.push(field).ok().unwrap();
        }
        records.push(ActionRecord { fields }).ok().unwrap();
    }
    let len = round_trip(response(Response_::Response::RecordsPage(RecordsPage {
        records,
        page_token: bytes(&[0xff; limits::MAX_PAGE_TOKEN_LEN]),
    })));
    assert!(len < limits::MAX_RESPONSE_LEN / 2, "{len}");
}

#[test]
fn a_rejection_carries_a_reason() {
    let mut error = Error {
        code: ErrorCode::Rejected,
        ..Default::default()
    };
    error.set_reason(text("already_provisioned"));
    let response = Response {
        protocol_version: PROTOCOL_VERSION,
        request_id: 1,
        response: Some(Response_::Response::Error(error)),
    };
    let mut buf = [0u8; 64];
    let len = encode(&response, &mut buf).unwrap();
    assert!(decode::<Response>(&buf[..len]).unwrap() == response);
}

// Memory budgets of the generated types. The control task builds and moves
// these on the stack of a microcontroller, so growth must fail here and not
// as a stack overflow on the device. Raising a budget is a deliberate
// decision: measure the control task again and update `resource-budget.md`.
// Measured: 736, 1824, 48, 56, 792 (twelve services), 1192, 1504 (config read) and 728 (config
// patch) bytes, with a few percent of
// headroom. Before the compact layout: 760, 2616, 352, 88, 792 and 1272 (the
// last one for a page of eight values).
const REQUEST_BUDGET: usize = 768;
// A status value or action result is up to 64 bytes (it was 32): a route list
// reports a complete 64-byte endpoint. That costs 360 B in the `Response`; the
// worst encoded response still fits `MAX_RESPONSE_LEN`.
const RESPONSE_BUDGET: usize = 2200;
const FIELD_DESCRIPTOR_BUDGET: usize = 56;
const FIELD_VALUE_BUDGET: usize = 96;
// Sixteen services (twelve before the control endpoints): 1048 bytes measured.
const SERVICES_STATUS_BUDGET: usize = 1088;
const SERVICE_STATUS_BUDGET: usize = 1900;
const CONFIG_SECTION_BUDGET: usize = 1536;
const PATCH_BUDGET: usize = 768;

#[test]
fn generated_types_stay_within_their_memory_budgets() {
    use core::mem::size_of;
    for (name, size, budget) in [
        ("Request", size_of::<Request>(), REQUEST_BUDGET),
        ("Response", size_of::<Response>(), RESPONSE_BUDGET),
        (
            "FieldDescriptor",
            size_of::<FieldDescriptor>(),
            FIELD_DESCRIPTOR_BUDGET,
        ),
        ("FieldValue", size_of::<FieldValue>(), FIELD_VALUE_BUDGET),
        (
            "GetServicesStatusResponse",
            size_of::<GetServicesStatusResponse>(),
            SERVICES_STATUS_BUDGET,
        ),
        (
            "GetServiceStatusResponse",
            size_of::<GetServiceStatusResponse>(),
            SERVICE_STATUS_BUDGET,
        ),
        (
            "GetConfigSectionResponse",
            size_of::<GetConfigSectionResponse>(),
            CONFIG_SECTION_BUDGET,
        ),
        (
            "PatchConfigSectionRequest",
            size_of::<PatchConfigSectionRequest>(),
            PATCH_BUDGET,
        ),
    ] {
        std::println!("size_of::<{name}>() = {size}");
        assert!(size <= budget, "{name} is {size} bytes, budget {budget}");
    }
}

fn stream_info(files: usize) -> StreamInfo {
    let mut info = StreamInfo {
        service_id: u32::MAX,
        id: u32::MAX,
        ..Default::default()
    };
    for id in 0..files as u32 {
        info.files
            .push(StreamFile {
                id,
                name: text("rohi4294967295.log.lz4"),
                size_bytes: u64::MAX,
            })
            .ok()
            .unwrap();
    }
    info
}

#[test]
fn an_action_returns_a_stream_of_the_most_files() {
    let len = round_trip(response(Response_::Response::ActionStream(stream_info(
        limits::MAX_STREAM_FILES,
    ))));
    assert!(len < limits::MAX_RESPONSE_LEN, "{len}");
}

#[test]
fn a_stream_chunk_and_its_requests_round_trip() {
    let read = Request {
        protocol_version: PROTOCOL_VERSION,
        request_id: u32::MAX,
        request: Some(Request_::Request::ReadStream(ReadStreamRequest {
            service_id: u32::MAX,
            stream_id: u32::MAX,
            file_id: u32::MAX,
            offset: u64::MAX,
        })),
    };
    let mut buf = [0u8; limits::MAX_REQUEST_LEN];
    let len = encode(&read, &mut buf).unwrap();
    assert!(decode::<Request>(&buf[..len]).unwrap() == read);

    let close = Request {
        protocol_version: PROTOCOL_VERSION,
        request_id: 2,
        request: Some(Request_::Request::CloseStream(CloseStreamRequest {
            service_id: 7,
            stream_id: 8,
        })),
    };
    let len = encode(&close, &mut buf).unwrap();
    assert!(decode::<Request>(&buf[..len]).unwrap() == close);

    let chunk = ReadStreamResponse {
        stream_id: u32::MAX,
        file_id: u32::MAX,
        offset: u64::MAX,
        data: bytes(&[0xA5; limits::MAX_STREAM_CHUNK]),
        eof: true,
    };
    let len = round_trip(response(Response_::Response::ReadStream(chunk)));
    assert!(len < limits::MAX_RESPONSE_LEN, "{len}");
    round_trip(response(Response_::Response::CloseStream(
        CloseStreamResponse {},
    )));
}

#[test]
fn the_response_fits_the_limit_in_the_worst_case() {
    assert!(Response::MAX_SIZE.unwrap() <= limits::MAX_RESPONSE_LEN);
}

#[test]
fn the_feed_page_envelope_field_matches_the_wire_schema() {
    let response = Response {
        protocol_version: PROTOCOL_VERSION,
        request_id: 7,
        response: Some(Response_::Response::FeedPage(FeedPage::default())),
    };
    let mut buf = [0u8; 16];
    let len = encode(&response, &mut buf).unwrap();
    // Field 28 of `Response`, length-delimited.
    assert_eq!(&buf[..len], &[0x08, 0x02, 0x10, 0x07, 0xe2, 0x01, 0x00]);
}

#[test]
fn every_result_format_is_one_field_of_discovery() {
    for (format, number) in [
        (ResultFormat::Empty, 1),
        (ResultFormat::Inline, 2),
        (ResultFormat::Records, 3),
        (ResultFormat::Feed, 4),
        (ResultFormat::Stream, 5),
    ] {
        let mut buf = [0u8; 16];
        let info = ActionInfo {
            result_format: format,
            ..Default::default()
        };
        let len = encode(&info, &mut buf).unwrap();
        // Field 7, varint; the access field is left out while it is unspecified.
        assert_eq!(&buf[..len], &[0x38, number]);
        assert_eq!(
            decode::<ActionInfo>(&buf[..len]).unwrap().result_format,
            format
        );
    }
    // No format is the unspecified one, which a device never sends.
    let mut buf = [0u8; 16];
    assert_eq!(encode(&ActionInfo::default(), &mut buf), Ok(0));
}

fn full_page() -> FeedPage {
    FeedPage {
        session: u32::MAX,
        cursor: u64::MAX,
        oldest_sequence: u64::MAX,
        newest_sequence: u64::MAX,
        reset: true,
        gap: u64::MAX,
        data: bytes(&[b'x'; limits::MAX_FEED_CHUNK]),
    }
}

#[test]
fn a_full_feed_page_fits_the_response_limit_with_room_to_spare() {
    // The page is bounded at compile time: data of at most `MAX_FEED_CHUNK`
    // bytes and a fixed amount of metadata.
    const METADATA: usize = 2 + 2 + 5 + 3 * 11 + 2 + 11 + 5;
    assert_eq!(limits::MAX_FEED_CHUNK, 512);
    let worst = FeedPage::MAX_SIZE.unwrap();
    assert!(worst <= limits::MAX_FEED_CHUNK + METADATA + 8, "{worst}");
    let reply = response(Response_::Response::FeedPage(full_page()));
    let len = round_trip(reply);
    assert!(len <= limits::MAX_RESPONSE_LEN / 2, "{len}");
    assert!(len > limits::MAX_FEED_CHUNK);
}

#[test]
fn a_feed_page_above_its_bound_is_a_capacity_error() {
    let mut buf = [0u8; 32];
    // Field 7 (`data`), length 513, but only a few bytes follow: the bound is
    // checked before the bytes are read.
    buf[0] = 0x3a;
    buf[1] = 0x81;
    buf[2] = 0x04;
    assert_eq!(decode::<FeedPage>(&buf[..3]), Err(DecodeError::Capacity));
}

#[test]
fn the_feed_page_does_not_grow_the_largest_message() {
    // The page has the capacity of a stream chunk: the largest response of the
    // control task is not made larger by it.
    assert!(core::mem::size_of::<FeedPage>() <= core::mem::size_of::<ReadStreamResponse>() + 40);
}

#[test]
fn the_result_envelope_fields_match_the_wire_schema() {
    let mut buf = [0u8; 16];
    let head = [0x08, 0x02, 0x10, 0x07];
    let encoded = |response: Response_::Response| {
        let message = Response {
            protocol_version: PROTOCOL_VERSION,
            request_id: 7,
            response: Some(response),
        };
        let mut buf = [0u8; 16];
        let len = encode(&message, &mut buf).unwrap();
        buf[..len].to_vec()
    };
    // Length-delimited fields 22, 25, 26, 27, 28 and 29 of `Response`.
    for (case, tag) in [
        (Response_::Response::ActionEmpty(Empty {}), 0xb2),
        (
            Response_::Response::ActionStream(StreamInfo::default()),
            0xca,
        ),
        (
            Response_::Response::ActionInline(InlineResult::default()),
            0xd2,
        ),
        (
            Response_::Response::RecordsPage(RecordsPage::default()),
            0xda,
        ),
        (Response_::Response::FeedPage(FeedPage::default()), 0xe2),
        (
            Response_::Response::CloseResultPage(CloseResultPageResponse::default()),
            0xea,
        ),
    ] {
        let mut expected = head.to_vec();
        expected.extend_from_slice(&[tag, 0x01, 0x00]);
        assert_eq!(encoded(case), expected);
    }
    // Fields 25 and 26 of `Request`.
    let request = |call: Request_::Request| Request {
        protocol_version: PROTOCOL_VERSION,
        request_id: 7,
        request: Some(call),
    };
    let len = encode(
        &request(Request_::Request::ReadResultPage(
            ReadResultPageRequest::default(),
        )),
        &mut buf,
    )
    .unwrap();
    assert_eq!(&buf[..len], &[0x08, 0x02, 0x10, 0x07, 0xca, 0x01, 0x00]);
    let len = encode(
        &request(Request_::Request::CloseResultPage(
            CloseResultPageRequest::default(),
        )),
        &mut buf,
    )
    .unwrap();
    assert_eq!(&buf[..len], &[0x08, 0x02, 0x10, 0x07, 0xd2, 0x01, 0x00]);
}

#[test]
fn an_inline_result_and_a_records_page_are_not_the_same_message() {
    // `Empty`, an empty `Inline` and an empty collection are three messages.
    let message = |response: Response_::Response| {
        let mut buf = [0u8; 16];
        let len = encode(&self::response(response), &mut buf).unwrap();
        buf[..len].to_vec()
    };
    let empty = message(Response_::Response::ActionEmpty(Empty {}));
    let inline = message(Response_::Response::ActionInline(InlineResult::default()));
    let records = message(Response_::Response::RecordsPage(RecordsPage::default()));
    assert!(empty != inline && inline != records && empty != records);
}

#[test]
fn a_page_request_round_trips_with_its_token() {
    let token = [0x01, 0x02, 0x03, 0x04, 0x05, 0x06];
    let read = Request {
        protocol_version: PROTOCOL_VERSION,
        request_id: 9,
        request: Some(Request_::Request::ReadResultPage(ReadResultPageRequest {
            service_id: u32::MAX,
            action_id: u32::MAX,
            page_token: bytes(&token),
        })),
    };
    let mut buf = [0u8; limits::MAX_REQUEST_LEN];
    let len = encode(&read, &mut buf).unwrap();
    assert!(decode::<Request>(&buf[..len]).unwrap() == read);
    let close = Request {
        request: Some(Request_::Request::CloseResultPage(CloseResultPageRequest {
            service_id: 1,
            action_id: 2,
            page_token: bytes(&token),
        })),
        ..read
    };
    let len = encode(&close, &mut buf).unwrap();
    assert!(decode::<Request>(&buf[..len]).unwrap() == close);
}

#[test]
fn a_page_token_above_its_bound_is_a_capacity_error() {
    let mut buf = [0u8; 32];
    // Field 3 (`page_token`) of the request, one byte more than the bound.
    buf[0] = 0x1a;
    buf[1] = limits::MAX_PAGE_TOKEN_LEN as u8 + 1;
    let len = 2 + limits::MAX_PAGE_TOKEN_LEN + 1;
    assert_eq!(
        decode::<ReadResultPageRequest>(&buf[..len]),
        Err(DecodeError::Capacity)
    );
}

#[test]
fn the_worst_records_page_fits_the_response_limit() {
    // Every record with every field at its bound, the longest token.
    let mut records = Vec::new();
    for _ in 0..limits::MAX_RECORDS {
        let mut fields = Vec::new();
        for id in 0..limits::MAX_RECORD_FIELDS as u32 {
            fields
                .push(string_field(
                    u32::MAX - id,
                    &"x".repeat(limits::MAX_FIELD_VALUE_LEN),
                ))
                .ok()
                .unwrap();
        }
        records.push(ActionRecord { fields }).ok().unwrap();
    }
    let page = RecordsPage {
        records,
        page_token: bytes(&[0xff; limits::MAX_PAGE_TOKEN_LEN]),
    };
    // The page leaves room for the envelope around it.
    assert!(page.compute_size() <= limits::MAX_RESPONSE_LEN - 16);
    assert!(RecordsPage::MAX_SIZE.unwrap() + 16 <= limits::MAX_RESPONSE_LEN);
    round_trip(response(Response_::Response::RecordsPage(page)));
}

#[test]
fn the_worst_inline_result_fits_the_response_limit() {
    let mut fields = Vec::new();
    for id in 0..limits::MAX_RECORD_FIELDS as u32 {
        fields
            .push(string_field(
                u32::MAX - id,
                &"x".repeat(limits::MAX_FIELD_VALUE_LEN),
            ))
            .ok()
            .unwrap();
    }
    round_trip(response(Response_::Response::ActionInline(InlineResult {
        fields,
    })));
}
