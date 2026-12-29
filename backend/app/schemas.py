"""Pydantic request and response schemas."""

from typing import Literal
from pydantic import BaseModel, Field


RoleType = Literal["admin", "data_team_lead", "data_team", "qa_team_lead", "team_lead_qa", "db_team_lead", "db_team"]
TaskStatusType = Literal[
    "monthly_required",
    "shp_received",
    "assigned",
    "in_process",
    "ready_for_qa",
    "qa_completed",
]


class LoginRequest(BaseModel):
    email: str = Field(min_length=3, pattern=r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
    password: str
    expected_role: RoleType | None = None


class CreateUserRequest(BaseModel):
    name: str = Field(min_length=2, max_length=150)
    email: str = Field(min_length=3, pattern=r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
    password: str = Field(min_length=12)
    role: RoleType
    lead_id: int | None = None


class UpdateUserRequest(BaseModel):
    name: str | None = None
    role: RoleType | None = None
    lead_id: int | None = None
    is_active: bool | None = None
    password: str | None = None


class AssignLeadRequest(BaseModel):
    lead_id: int


class AssignDataTeamRequest(BaseModel):
    data_assignee_id: int


class AssignQARequest(BaseModel):
    qa_assignee_id: int


class AssignDBRequest(BaseModel):
    db_assignee_id: int


class DataWorkStatusRequest(BaseModel):
    action: Literal["start_process", "hold", "resume"]
    hold_reason: str | None = None


class QAReturnRequest(BaseModel):
    comments: str = Field(min_length=3)
    data_accuracy_pct: float | None = Field(default=None, ge=0, le=100)
    city_zones: int | None = Field(default=None, ge=0)
    applied_zones: int | None = Field(default=None, ge=0)
    zones_covered: int | None = Field(default=None, ge=0)


class DataZonesUpdateRequest(BaseModel):
    city_zones: int = Field(default=0, ge=0)
    applied_zones: int = Field(default=0, ge=0)


class QAZonesUpdateRequest(BaseModel):
    city_zones: int = Field(default=0, ge=0)
    applied_zones: int = Field(default=0, ge=0)
    zones_covered: int | None = Field(default=None, ge=0)


class AccuracyUpdateRequest(BaseModel):
    data_accuracy_pct: float | None = Field(default=None, ge=0, le=100)
    qa_accuracy_pct: float | None = Field(default=None, ge=0, le=100)


class TaskErrorCreateRequest(BaseModel):
    comment: str = Field(min_length=2)
    target_role: Literal["data_team", "team_lead_qa"] = "data_team"


class DBConfirmRequest(BaseModel):
    notes: str | None = None
    is_qa_mistake: bool = False


class DBCommentRequest(BaseModel):
    notes: str = Field(min_length=2)
    is_qa_mistake: bool = False


class DBReturnQARequest(BaseModel):
    comments: str = Field(min_length=2)
    qa_accuracy_pct: float = Field(ge=0, le=100)


class ResolveExceptionRequest(BaseModel):
    resolution_note: str | None = None


class GoogleSheetSettingsRequest(BaseModel):
    google_sheet_id: str
    google_sheet_tab: str = "Sheet1"
    google_sheet_sync_interval_minutes: int = Field(default=30, ge=5, le=1440)


OverlayStatusType = Literal["Yes/Done", "No/NA", "Yes/Pending"]


class UpdateCityOverlayRequest(BaseModel):
    overlay_status: OverlayStatusType | None = None
    overlay_modified_date: str | None = None


ChangeTypeLiteral = Literal["Geom", "Zones", "Geom & Zones"]


class ChangeTypeUpdateRequest(BaseModel):
    change_type: ChangeTypeLiteral | None = None
