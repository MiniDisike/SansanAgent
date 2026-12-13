import{i as ErrorCodes}from"./missing-scope-error-BTfzD6En.mjs";import{p as errorShape}from"./error-codes-CVDQ5Ubw.mjs";
//!src/gateway/server-methods/connect.ts
const connectHandlers={connect:({respond:e})=>{e(false,void 0,errorShape(ErrorCodes.INVALID_REQUEST,`connect is only valid as the first request`))}};export{connectHandlers};