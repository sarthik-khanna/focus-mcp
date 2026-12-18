import { Button } from "@/components/ui/button";
import { formatPrice } from "../lib/format";
import "./pricing-card.css";

type Props = { plan: string; price: number; features: string[] };

export function PricingCard({ plan, price, features }: Props) {
  return (
    <div className="pricing-card" data-testid="pricing-card">
      <h3 className="card-title">{plan}</h3>
      <p className="card-price">{formatPrice(price)}</p>
      <ul>
        {features.map((f) => (
          <li key={f}>{f}</li>
        ))}
      </ul>
      <Button className="cta">Get Started</Button>
    </div>
  );
}

export const PricingBadge = () => <span className="badge">Popular</span>;
