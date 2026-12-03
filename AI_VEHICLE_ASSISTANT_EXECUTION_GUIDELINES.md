# AI Vehicle Assistant — Implementation Instructions

Read and thoroughly analyze the following two Markdown files:

- `AI_VEHICLE_ASSISTANT_IMPLEMENTATION.md`
- `AI_VEHICLE_ASSISTANT_BACKEND_REQUIREMENTS.md`

Treat both documents as the primary technical specifications and mandatory implementation requirements for the AI Vehicle Assistant feature.

Your responsibility is to implement all applicable requirements within the current project's scope while maintaining a secure, scalable, maintainable, and production-ready architecture.

## 1. Initial Project Analysis

Before making any modifications:

- Analyze the entire existing project architecture.
- Review existing functions, services, controllers, models, components, and API integrations.
- Understand the existing authentication and authorization mechanisms.
- Review existing AI integration and conversation management functionality.
- Identify reusable functionality.
- Identify security vulnerabilities and potential performance issues.
- Identify dependencies between existing and newly required features.
- Review both specification files and identify any conflicting or incomplete requirements.
- Prepare a structured implementation plan.

After completing the analysis, proceed with actual implementation.

## 2. Mandatory Development Rules

- Do not delete any existing file, function, service, component, endpoint, database record, or working feature without informing me beforehand and obtaining my explicit approval.
- Do not disable or break existing functionality.
- Do not duplicate existing functions, services, models, components, or endpoints.
- If equivalent functionality already exists, improve and extend it instead of creating a duplicate.
- Reuse existing architecture, utilities, libraries, and shared components.
- Do not introduce unnecessary dependencies.
- Do not perform major architectural changes without justification and prior approval.
- Maintain backward compatibility wherever technically possible.
- Do not use temporary workarounds as permanent solutions.
- Do not use placeholders or fabricated data as production functionality.
- Preserve unrelated existing code and uncommitted project changes.
- Respect the separation of responsibilities between the application and Backend.

## 3. Code Architecture and Organization

Ensure that all newly implemented and modified code follows professional software engineering practices.

Follow the project's existing architectural patterns and apply the following principles where appropriate:

- SOLID Principles.
- DRY — Don't Repeat Yourself.
- KISS — Keep It Simple.
- Clean Code.
- Separation of Concerns.
- Single Responsibility Principle.
- Single Source of Truth.
- Modular Architecture.
- Dependency Injection.
- Reusability.
- Maintainability.
- Scalability.
- Testability.

Additional requirements:

- Organize files and directories logically.
- Use clear and consistent naming conventions.
- Keep functions and classes focused on specific responsibilities.
- Avoid unnecessarily large files, functions, and classes.
- Separate business logic from UI components and API communication.
- Centralize shared validation and error-handling logic.
- Avoid hardcoded configuration values.
- Avoid unnecessary code complexity and overengineering.
- Use strong typing wherever supported by the existing technology stack.
- Add meaningful comments only where necessary.
- Maintain consistency with the project's existing coding standards.
- Remove no existing code without my approval, even if it appears unused.

## 4. Security Requirements

Security must be treated as a mandatory requirement throughout implementation, not as an optional final step.

### Authentication and Authorization

- Reuse the existing authentication mechanism.
- Verify user identity and access permissions.
- Verify vehicle ownership and access authorization on the Backend for every relevant request.
- Verify conversation ownership.
- Verify access to diagnostic sessions, maintenance records, sensor readings, and other referenced resources.
- Prevent unauthorized access to another user's vehicles or conversations.
- Prevent IDOR and Broken Object Level Authorization (BOLA) vulnerabilities.
- Never rely exclusively on client-side authorization checks.
- Apply the principle of least privilege.

### API Security

- Validate all incoming requests and outgoing responses.
- Implement appropriate input validation and sanitization.
- Use secure HTTPS communication.
- Implement appropriate rate limiting.
- Prevent duplicate request processing.
- Implement request size limits.
- Implement timeout and cancellation mechanisms.
- Handle authentication token expiration securely.
- Do not expose internal server errors, stack traces, or sensitive configuration information to users.
- Use parameterized database queries if implementing Backend functionality.
- Prevent SQL Injection, XSS, CSRF, SSRF, and other applicable security vulnerabilities.

### AI and Gemini Security

- Keep Gemini API integration exclusively on the Backend.
- Never expose Gemini API keys to the application.
- Store sensitive credentials securely using the existing secret management mechanism.
- Never hardcode API keys, passwords, or authentication tokens.
- Implement safeguards against prompt injection and indirect prompt injection.
- Treat user messages, vehicle records, maintenance notes, and AI-generated content as untrusted input.
- Prevent sensitive information leakage through AI responses.
- Prevent cross-user and cross-vehicle context leakage.
- Validate all structured AI responses before using them.
- Validate AI-generated evidence references against actual authorized records.
- Never execute AI-generated content as application code.
- Never allow AI-generated commands to directly control vehicle ECUs.
- Use an explicit allowlist for supported AI-suggested actions.
- Require explicit user confirmation before executing actions that modify data.
- Ensure the AI assistant cannot bypass existing application security rules.

### Data Protection and Privacy

- Isolate each user's information.
- Isolate each vehicle's information.
- Isolate conversation history.
- Minimize the amount of sensitive information sent to Gemini.
- Only retrieve information relevant to the current question.
- Avoid unnecessarily exposing VIN, location information, personal information, and other sensitive data.
- Prevent sensitive information from appearing in logs.
- Protect stored data and authentication credentials using appropriate security mechanisms.
- Respect existing data retention and deletion policies.

## 5. Performance and Resource Optimization

Ensure that the implementation remains efficient and scalable.

- Avoid unnecessary API requests.
- Avoid unnecessary database queries where Backend implementation is in scope.
- Avoid repeatedly sending the complete vehicle history to Gemini.
- Retrieve only relevant vehicle context.
- Optimize AI token consumption.
- Implement appropriate pagination for conversation history.
- Use caching only where appropriate and secure.
- Prevent cached information from leaking between users or vehicles.
- Prevent duplicate AI analysis requests.
- Implement controlled retry mechanisms.
- Avoid infinite retry loops.
- Support request cancellation.
- Optimize streaming response handling.
- Avoid blocking the application UI.
- Prevent memory leaks.
- Optimize asynchronous operations.
- Ensure proper resource cleanup.
- Handle concurrent requests safely.
- Prevent race conditions when switching vehicles or conversations.

The implementation must remain efficient even when the number of users, vehicles, diagnostic records, and conversations increases significantly.

## 6. Implementation Requirements

Implement all applicable requirements described in:

- `AI_VEHICLE_ASSISTANT_IMPLEMENTATION.md`
- `AI_VEHICLE_ASSISTANT_BACKEND_REQUIREMENTS.md`

Ensure proper integration of:

- Vehicle-Specific AI Assistant.
- Multi-Turn Conversations.
- Conversation History.
- Vehicle Context Retrieval.
- Diagnostic History.
- DTC Analysis.
- Freeze Frame Data.
- Maintenance History.
- Historical Sensor Data.
- Live Sensor Data.
- Vehicle Health Baseline.
- Vehicle Health Score.
- Evidence-Based AI Responses.
- Dynamic Suggested Questions.
- AI Suggested Actions.
- Streaming Responses.
- User Feedback.
- Error Handling.
- Security and Authorization.

Review existing implementations before creating any new functionality.

Do not modify unrelated application features or firmware unless a genuine technical dependency makes it necessary.

## 7. Testing and Quality Assurance

After implementation, perform all applicable tests, including:

- Unit Tests.
- Integration Tests.
- API Contract Tests.
- Authentication Tests.
- Authorization Tests.
- Vehicle Ownership Validation Tests.
- Conversation Isolation Tests.
- Cross-Vehicle Data Leakage Tests.
- Cross-User Data Leakage Tests.
- Prompt Injection Resistance Tests.
- Input Validation Tests.
- AI Response Validation Tests.
- Rate Limiting Tests.
- Streaming Tests.
- Request Cancellation Tests.
- Error Handling Tests.
- Performance Tests.
- Regression Tests.

Pay particular attention to the following scenarios:

- A user attempts to access another user's vehicle.
- A user attempts to access another vehicle's conversation.
- A user submits unauthorized diagnostic record identifiers.
- A user switches vehicles while an AI response is being generated.
- Gemini returns malformed or unexpected response data.
- Gemini generates unsupported or unauthorized actions.
- A user attempts to manipulate AI instructions through conversation messages or vehicle records.
- Backend services become unavailable.
- The same request is submitted multiple times.
- Historical vehicle information is incomplete or unavailable.
- Live vehicle data is outdated or disconnected.

Verify that all existing functionality continues to work correctly.

Run the applicable build, linting, formatting, type-checking, dependency security checks, and automated test commands.

Fix issues introduced by the new implementation.

Do not claim that any test has passed unless it has actually been executed successfully.

## 8. Implementation Progress Tracking

Create or update:

`IMPLEMENTATION_PROGRESS.md`

Use this file to track every requirement from both specification documents.

For each requirement, record:

- Requirement ID.
- Requirement Description.
- Source Specification.
- Implementation Status.
- Related Files.
- Security Considerations.
- Testing Status.
- Implementation Evidence.
- Remaining Dependencies.
- Known Limitations.

Use the following statuses:

- Pending.
- In Progress.
- Implemented.
- Tested.
- Requires Backend Implementation.
- Requires Integration Testing.
- Blocked.

Update the file throughout the implementation process.

Do not mark incomplete or unverified requirements as completed.

## 9. Mandatory Documentation and Final Deliverables

After completing the implementation, create or update the following documentation files.

### AI_VEHICLE_ASSISTANT_IMPLEMENTATION.md

Update the existing document to reflect the actual implementation, including:

- Implemented Architecture.
- Modified Files.
- Newly Created Files.
- Reused Existing Services.
- Implemented Features.
- Technical Decisions.
- Integration Workflow.
- Known Limitations.

### AI_VEHICLE_ASSISTANT_BACKEND_REQUIREMENTS.md

Keep this document synchronized with the actual API contracts and integration requirements.

Clearly document:

- Existing Endpoints.
- Implemented Endpoints, if Backend development is within the current project's scope.
- Required Endpoint Modifications.
- Missing Endpoints.
- Request and Response Structures.
- Authentication and Authorization Requirements.
- Security Requirements.
- Remaining Integration Dependencies.

### SECURITY_REVIEW.md

Create a dedicated security review document containing:

- Identified Security Vulnerabilities.
- Implemented Security Measures.
- Authentication and Authorization Review.
- Vehicle Ownership Validation.
- Conversation Isolation.
- API Security Review.
- Gemini Integration Security.
- Prompt Injection Protection.
- Sensitive Data Protection.
- Dependency Security Review.
- Security Test Results.
- Remaining Security Risks.
- Recommended Security Improvements.

Classify identified security issues according to their severity:

- Critical.
- High.
- Medium.
- Low.
- Informational.

### CHANGELOG.md

Document all significant modifications, additions, improvements, and fixes.

### TEST_REPORT.md

Document all executed tests, results, failed tests, unresolved issues, and unverified functionality.

### IMPLEMENTATION_PROGRESS.md

Provide the final requirement-by-requirement implementation status.

If equivalent documentation already exists, update it instead of creating duplicate files.

## 10. Final Code and Security Audit

Before declaring the task complete:

1. Reread both original specification files.
2. Perform a requirement-by-requirement implementation audit.
3. Review all newly created and modified code.
4. Verify that no duplicate functionality has been introduced.
5. Verify that the code follows the existing project architecture.
6. Review authentication and authorization.
7. Review vehicle and conversation data isolation.
8. Review API security.
9. Review AI and Gemini integration security.
10. Review performance and resource consumption.
11. Verify error handling.
12. Execute all applicable tests.
13. Verify that existing functionality remains operational.
14. Update all documentation.
15. Clearly identify incomplete, blocked, and unverified requirements.

Provide a final implementation report containing:

- Completed Features.
- Modified Files.
- Newly Created Files.
- Reused Existing Functionality.
- Security Improvements.
- Performance Improvements.
- Architectural Improvements.
- Test Results.
- Remaining Backend Requirements.
- Remaining Security Risks.
- Known Limitations.
- Recommended Future Improvements.

## Final Instructions

Do not stop after reading the documents, analyzing the project, preparing a plan, or providing theoretical recommendations.

Proceed with actual implementation, integration, security improvements, testing, and documentation.

If the current project is the application, implement the application-side requirements and prepare the required Backend integrations without building an unrelated Backend or designing its database.

If the current project is the Backend, implement the applicable Backend requirements using the existing architecture, services, authentication mechanisms, and database infrastructure.

Do not introduce duplicate implementations across either project.

Only request my approval when:

- Deleting existing files, functionality, commands, or data.
- Introducing breaking changes.
- Performing major architectural modifications.
- Performing destructive database operations.
- Replacing critical existing dependencies or security mechanisms.

If a requirement cannot be implemented because of a technical limitation or missing dependency, document the exact reason and continue implementing the remaining feasible requirements.

Prioritize security, code quality, maintainability, reliability, scalability, and backward compatibility throughout the entire implementation.

The task is not complete until all technically feasible requirements have been implemented, reviewed, tested, and documented.

Start now by reading both Markdown files and analyzing the existing project, then proceed with implementation.
