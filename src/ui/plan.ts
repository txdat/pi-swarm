export interface PlanThread {
  id: string;
  title: string;
  outcome: string;
}

export interface PlanTask {
  id: string;
  title: string;
  thread: string;
  assignee: string;
}

export interface PlanView {
  goal: string | null;
  threads: PlanThread[];
  tasks: PlanTask[];
}

export const parsePlan = (_raw: string): PlanView | null => {
  throw new Error("not implemented");
};

export const readPlan = async (_file: string): Promise<PlanView | null> => {
  throw new Error("not implemented");
};
