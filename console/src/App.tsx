import { AgentStatus } from "./AgentStatus";
import { ProgramOperationsSection } from "./ProgramOperations/ProgramOperationsPanel";

export function App() {
  return (
    <div className="w-full h-full max-w-[100svw] mx-auto px-4 py-4 md:p-8 relative z-10">
      <AgentStatus />
      <ProgramOperationsSection />
    </div>
  );
}

export default App;
