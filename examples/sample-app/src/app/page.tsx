import Hero from "../components/Hero";
import { PricingCard } from "@/components/PricingCard";

export default function Page() {
  return (
    <main>
      <Hero />
      <PricingCard plan="Pro" price={499} features={["A", "B"]} />
    </main>
  );
}
